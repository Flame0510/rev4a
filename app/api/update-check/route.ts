import { NextResponse } from 'next/server';
import { execFile, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'fs';
import { join } from 'path';
import { requireAuthJWT } from '@/lib/rev4a-auth';
import { REV4A_DATA } from '@/lib/rev4a-paths';
import { adoptPid, claimUpdate, CLAIM_ENV, failClaimed } from '@/lib/update-state';
import { checkTarball, REGISTRY, updateOffer, type TarballStatus } from '@/lib/npm-release';

// Fallback used only when package.json cannot be read — the published npm
// package name is the single source of truth, so never hardcode it elsewhere.
const FALLBACK_PKG_NAME = 'rev4a';

/**
 * The installed package's name and version. `version` is **null when it cannot be read**
 * — never a placeholder like `0.0.0`: during `rev4a update` npm rewrites this very file,
 * and a transient read failure must not look like a version that changed.
 */
function getPackageInfo(): { version: string | null; name: string } {
  // cwd first (systemd sets WorkingDirectory), then relative to this module: a global
  // install started from elsewhere still finds its own package.json.
  const candidates = [join(process.cwd(), 'package.json'), join(__dirname, '..', '..', '..', 'package.json')];
  for (const pkgPath of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: unknown; name?: unknown };
      const version = typeof parsed.version === 'string' && parsed.version ? parsed.version : null;
      const name = typeof parsed.name === 'string' && parsed.name ? parsed.name : FALLBACK_PKG_NAME;
      if (version) return { version, name };
    } catch {
      // try the next candidate
    }
  }
  return { version: null, name: FALLBACK_PKG_NAME };
}

interface CachedResult {
  latest: string | null;
  tarball: TarballStatus;
  checkedAt: number;
  ttlMs: number;
}

let cache: CachedResult | null = null;
const CACHE_TTL_MS = 15 * 60 * 1000;
const PUBLISHING_TTL_MS = 60_000;
const FAILURE_RETRY_MS = 60_000;
let refreshing: Promise<CachedResult | null> | null = null;
/** Set while `npm view` keeps failing: every page load asks, and an offline host must not start npm each time. */
let failure: { count: number; retryAt: number } | null = null;

/** The latest published version. Rejects on a failure or an empty answer. */
function npmLatest(pkgName: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('npm', ['view', pkgName, 'version', '--registry', REGISTRY], { timeout: 10_000, killSignal: 'SIGKILL' }, (error, stdout) => {
      const version = stdout?.trim();
      if (error || !version) reject(error ?? new Error('npm view printed no version'));
      else resolve(version);
    });
  });
}

/** Ask npm for the latest version and, when it differs, whether its tarball downloads. Null when npm failed. */
async function refresh(pkgName: string, installed: string, now: number): Promise<CachedResult | null> {
  let latest: string;
  try {
    latest = await npmLatest(pkgName);
  } catch {
    const count = (failure?.count ?? 0) + 1;
    // 1, 2, 4, 8, then 15 minutes.
    failure = { count, retryAt: Date.now() + Math.min(FAILURE_RETRY_MS * 2 ** (count - 1), CACHE_TTL_MS) };
    return null;
  }
  failure = null;
  const tarball: TarballStatus = latest !== installed ? await checkTarball(pkgName, latest) : 'unknown';
  cache = { latest, tarball, checkedAt: now, ttlMs: tarball === 'missing' ? PUBLISHING_TTL_MS : CACHE_TTL_MS };
  return cache;
}

/**
 * GET /api/update-check
 */
export async function GET(request: Request): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const check = url.searchParams.get('check') === '1';

  const pkg = getPackageInfo();
  const installed = pkg.version;
  let latest: string | null = null;
  let tarball: TarballStatus = 'unknown';

  // Nothing to compare when the installed version is unknown: answer that, rather than
  // offering an update against a placeholder.
  if (check && installed) {
    const now = Date.now();
    if (cache && now - cache.checkedAt < cache.ttlMs) {
      latest = cache.latest;
      tarball = cache.tarball;
    } else {
      // Requests that arrive while a refresh runs share it: one `npm view` and one tarball
      // check, and every caller gets the same answer.
      // After a failure the last known version is served until the next try is due.
      if (!failure || now >= failure.retryAt) {
        refreshing ??= refresh(pkg.name || FALLBACK_PKG_NAME, installed, now).finally(() => { refreshing = null; });
      }
      const fresh = await refreshing;
      if (fresh) {
        latest = fresh.latest;
        tarball = fresh.tarball;
      } else if (cache) {
        latest = cache.latest;
        // `npm view` failed: an expired "still publishing" answer must not keep hiding the
        // update; the updater waits for the tarball itself.
        tarball = cache.tarball === 'missing' ? 'unknown' : cache.tarball;
      }
    }
  }

  // Compare even cached results against the installed version read for this request.
  return NextResponse.json({ installed, latest, ...updateOffer({ installed, latest, tarball }), package: getPackageInfo().name, log: 'update.log' });
}

/**
 * POST /api/update-check
 *
 * Spawns `rev4a update` as a detached background process: it installs the latest
 * version and calls `rev4a restart`. The CLI writes `.restart-flag` so `rev4a serve`
 * restarts the child (`rev4a _run`) with the new binary. The server stays up through
 * install and build. The CLI fallback only signals the dashboard server if its
 * recorded PID and OS start time still match.
 *
 * The child's output goes to `update.log` in the data directory: since the update
 * restarts this process mid-run, that file is the only record of what happened.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const denied = await requireAuthJWT(request);
  if (denied) return denied;

  const dataDir = join(REV4A_DATA, 'data');

  const logPath = join(dataDir, 'update.log');

  try {
    mkdirSync(dataDir, { recursive: true });
  } catch {
    return NextResponse.json({ success: false, error: 'Could not prepare the update directory.' }, { status: 500 });
  }

  // One update at a time (two tabs, or a terminal update already running). The check and
  // the write of `starting` are one synchronous step with no await between them and
  // before anything is spawned, so two simultaneous requests cannot both pass. The pid is
  // this server's for the moment; the child's replaces it once it exists.
  const claim = randomBytes(12).toString('hex');
  const claimed = claimUpdate(dataDir, { from: getPackageInfo().version, claim, pid: process.pid });
  if (!claimed.ok) {
    return NextResponse.json({ success: false, error: 'An update is already running.' }, { status: 409 });
  }

  let log: number | null = null;
  try {
    log = openSync(logPath, 'a');
    appendFileSync(logPath, `\n[${new Date().toISOString()}] rev4a update ${claimed.state?.startedAt}, started from the dashboard\n`);
  } catch {
    // Unwritable log: run the update anyway, we just lose the record.
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn('rev4a', ['update'], {
      stdio: log === null ? 'ignore' : ['ignore', log, log],
      detached: true,
      cwd: dataDir,
      // The updater recognises its own claim and does not refuse to start because of it.
      env: { ...process.env, [CLAIM_ENV]: claim },
    });
    if (log !== null) closeSync(log);
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    try { appendFileSync(logPath, `[dashboard] could not start the update: ${message}\n`); } catch {}
    failClaimed(dataDir, claim, `Could not start the update: ${message}`);
    return NextResponse.json({ success: false, error: 'Could not start the update.' }, { status: 500 });
  }
  child.unref();

  // The updater exists: its pid replaces ours, but only if the state still carries this
  // claim. A fast updater may already have moved on, failed or cleared it; then it stays.
  if (child.pid) adoptPid(dataDir, claim, child.pid);

  return NextResponse.json({
    success: true,
    message: 'Update started. Rev4a restarts itself once the new version is installed.',
    log: 'update.log',
  });
}
