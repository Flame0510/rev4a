/**
 * MongoDB credential: the steps around the standard native delivery (native.ts).
 *
 * A MongoDB switch-on does more than a store entry: it checks or installs `mongosh` in the agent, makes
 * sure Rev4a's shared skill `rev4a-mongodb` is on the host, writes the store entry and the skill
 * entry (native.ts runEnable), and then asks OpenClaw whether the skill is really eligible.
 * Everything here takes the exec primitives (and the skill deployer) as arguments, so a test
 * runs it without Docker. Imports only native.ts.
 *
 * The connection string holds a password: it never reaches argv or a shell script (the store
 * write sends it on stdin), and every error text built from command output goes through
 * {@link redact} with the secret values.
 */

import { assertDeliverable, redact, runDisable, runEnable, type NativeExec } from './native';

/** The only mongosh release Rev4a installs or upgrades its own installation to. */
export const MONGOSH_VERSION = '2.13.0';
export const MONGOSH_MIN_MAJOR = 2;
export const MONGODB_PROVIDER_ID = 'mongodb';
export const MONGODB_SKILL = 'rev4a-mongodb';

/** `npm install -g --prefix` target. `/root` is the agent's persistent volume, so mongosh survives a recreate. */
export const MONGOSH_PREFIX = '/root/.local';
export const MONGOSH_BIN = `${MONGOSH_PREFIX}/bin/mongosh`;

/** The install can take minutes on a slow host or under emulation. */
export const MONGOSH_INSTALL_TIMEOUT_MS = 5 * 60_000;
export const MONGOSH_VERSION_TIMEOUT_MS = 30_000;
/** `openclaw skills info` took 7 s on a Mac. */
export const SKILL_INFO_TIMEOUT_MS = 60_000;

/**
 * Shared by the switch-on check and the detection digest. An unresolved link is foreign, and
 * only a launcher that actually resolves inside the npm package can be managed. Keep this
 * constant text free of single quotes for the digest's shell argument.
 */
export const MONGOSH_PROBE_SCRIPT = `
function probeMongosh(fs) {
  const bin = "/root/.local/bin/mongosh";
  const packageDir = "/root/.local/lib/node_modules/mongosh/";
  try { fs.lstatSync(bin); }
  catch (error) { return { kind: error.code === "ENOENT" ? "absent" : "unknown" }; }
  let resolved;
  try { resolved = fs.realpathSync(bin); }
  catch { return { kind: "foreign" }; }
  let realPackageDir = packageDir;
  try { realPackageDir = fs.realpathSync(packageDir) + "/"; } catch {}
  if (!resolved.startsWith(packageDir) && !resolved.startsWith(realPackageDir)) return { kind: "foreign" };
  let version = "";
  try {
    fs.accessSync(bin, fs.constants.X_OK);
    const pkg = JSON.parse(fs.readFileSync(packageDir + "package.json", "utf8"));
    if (typeof pkg.version === "string") version = pkg.version;
  } catch {}
  return { kind: "managed", version };
}
`;

/** Classify the launcher with a constant argv. Filesystem failures are reported in JSON, with exit 0. */
export const MONGOSH_CHECK_ARGV: readonly string[] = [
  'node', '-e', MONGOSH_PROBE_SCRIPT + 'process.stdout.write(JSON.stringify(probeMongosh(require("node:fs"))))',
];

export const MONGOSH_VERSION_ARGV: readonly string[] = [MONGOSH_BIN, '--version'];

/** The pinned install, as an argv array: no shell, nothing interpolated. */
export const MONGOSH_INSTALL_ARGV: readonly string[] = [
  'npm', 'install', '-g', '--prefix', MONGOSH_PREFIX, '--no-fund', '--no-audit', `mongosh@${MONGOSH_VERSION}`,
];

export const SKILL_INFO_ARGV: readonly string[] = ['openclaw', 'skills', 'info', MONGODB_SKILL, '--json'];

export interface SkillInfo {
  eligible: boolean;
  /** Everything OpenClaw reports as missing (bins, env, config…), flattened to names. */
  missing: string[];
  /** Whether the model is shown the skill; undefined when the output does not say. */
  modelVisible?: boolean;
}

/**
 * Read `openclaw skills info <name> --json`. The JSON may follow a banner line, so it is looked
 * for from the first line that starts with `{`. null when no object with a boolean `eligible`
 * can be read: the caller treats that as "could not read the skill state", never as eligible.
 */
export function parseSkillInfo(text: string): SkillInfo | null {
  const candidates: string[] = [text.trim()];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimStart().startsWith('{')) candidates.push(lines.slice(i).join('\n').trim());
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    let v: unknown;
    try { v = JSON.parse(c); } catch { continue; }
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const o = v as { eligible?: unknown; modelVisible?: unknown; missing?: unknown };
    if (typeof o.eligible !== 'boolean') continue;
    const missing: string[] = [];
    if (Array.isArray(o.missing)) {
      for (const x of o.missing) missing.push(String(x));
    } else if (o.missing && typeof o.missing === 'object') {
      for (const list of Object.values(o.missing as Record<string, unknown>)) {
        if (Array.isArray(list)) for (const x of list) missing.push(String(x));
      }
    }
    return {
      eligible: o.eligible,
      missing,
      ...(typeof o.modelVisible === 'boolean' ? { modelVisible: o.modelVisible } : {}),
    };
  }
  return null;
}

/** docker-exec.ts words a deadline as "timed out" (host-side kill or the in-container `timeout`). */
const isTimeout = (message: string): boolean => /timed out/i.test(message);

const lastLines = (text: string, n: number): string =>
  text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-n).join(' / ');

type MongoshCheck = { kind: 'absent' | 'foreign' } | { kind: 'managed'; version: string };

async function checkMongosh(exec: NativeExec): Promise<MongoshCheck> {
  const output = await exec.run([...MONGOSH_CHECK_ARGV]);
  try {
    const check = JSON.parse(output);
    if (check?.kind === 'absent' || check?.kind === 'foreign') return { kind: check.kind };
    if (check?.kind === 'managed' && typeof check.version === 'string') {
      return { kind: 'managed', version: check.version.trim() };
    }
  } catch { /* No valid classification. */ }
  throw new Error(`Could not check mongosh at ${MONGOSH_BIN}: make sure ${MONGOSH_PREFIX}/bin is a readable directory in the agent, then switch MongoDB on again`);
}

/**
 * The version `mongosh --version` printed (it prints the bare version, e.g. "2.5.10"). A line that
 * is only a version wins over a version inside other text (a banner or warning before it); each
 * part is at most 4 digits, so a long number or an IP address is never read as a version.
 * '' when none is found.
 */
export function parseMongoshVersionOutput(output: string): string {
  const part = '(?:0|[1-9]\\d{0,3})';
  const exact = new RegExp(`^\\s*v?(${part}\\.${part}\\.${part})(?:[-+][\\w.]{0,30})?\\s*$`, 'm').exec(output);
  if (exact) return exact[1];
  const loose = new RegExp(`(?<![\\d.])(${part}\\.${part}\\.${part})(?![\\d.])`).exec(output);
  return loose ? loose[1] : '';
}

async function foreignMongoshVersion(exec: NativeExec): Promise<string> {
  const prefix = `Could not use mongosh: ${MONGOSH_BIN} was not installed by Rev4a and`;
  const advice = 'Update or remove it, then switch MongoDB on again';
  let output: string;
  try {
    output = await exec.run([...MONGOSH_VERSION_ARGV], undefined, { timeoutMs: MONGOSH_VERSION_TIMEOUT_MS });
  } catch (e) {
    const message = (e as Error).message;
    // Docker itself unavailable says nothing about the launcher: keep that error as it is.
    if (/^Docker is not available/.test(message)) throw e;
    const reason = isTimeout(message) ? 'timed out answering --version' : 'does not run';
    throw new Error(`${prefix} ${reason}. ${advice}`);
  }
  const version = parseMongoshVersionOutput(output);
  if (!version) throw new Error(`${prefix} does not run. ${advice}`);
  if (Number(version.split('.')[0]) < MONGOSH_MIN_MAJOR) {
    throw new Error(`${prefix} is version ${version}; 2.0 or later is needed. ${advice}`);
  }
  return version;
}

function isPinnedMongosh(check: MongoshCheck): boolean {
  return check.kind === 'managed' && check.version === MONGOSH_VERSION;
}

/** Ensure a usable mongosh and return the version only when it was installed outside Rev4a. */
export async function ensureMongosh(exec: NativeExec): Promise<string | undefined> {
  const check = await checkMongosh(exec);
  if (check.kind === 'foreign') return foreignMongoshVersion(exec);
  if (isPinnedMongosh(check)) return;
  try {
    await exec.run([...MONGOSH_INSTALL_ARGV], undefined, { timeoutMs: MONGOSH_INSTALL_TIMEOUT_MS });
  } catch (e) {
    const msg = (e as Error).message;
    const cause = isTimeout(msg) ? 'timed out: ' : '';
    throw new Error(`Could not install mongosh: ${cause}${lastLines(msg, 3)}`);
  }
  // Verify the launcher and package after npm. The journal must never receive npm stdout.
  if (!isPinnedMongosh(await checkMongosh(exec))) {
    throw new Error('Could not install mongosh: the install did not finish');
  }
}

export interface MongodbDeps {
  /** Put the shared skill on the host (lib/rev4a-skills.ts). Throws on failure. */
  ensureSkill: (name: string) => Promise<void>;
  /** For the modelVisible warning. */
  warn?: (message: string) => void;
}

/**
 * Switch MongoDB on for one agent, in this order, stopping at the first failure:
 * 1. the version floor (nothing written on an older agent);
 * 2. mongosh in the agent (a failure writes nothing else);
 * 3. the shared skill on the host;
 * 4. the store entry, the skill entry and the reload (runEnable);
 * 5. `openclaw skills info`: not eligible (or a non-zero exit, or unreadable output) fails the
 *    switch-on and rolls back the store entry and the skill entry with the switch-off steps, so
 *    nothing half-on stays. A check that TIMED OUT fails the switch-on too but rolls nothing
 *    back: it says nothing about the skill, and this same path runs for a re-apply after a start
 *    and for an edited secret, where removing the entries would switch off a working credential
 *    because a slow host did not answer in time. The error asks for a retry.
 * mongosh itself stays installed on a rollback and on a switch-off.
 */
export async function enableMongodb(
  exec: NativeExec, secret: Record<string, string>, deps: MongodbDeps,
): Promise<{ note?: string; foreignVersion?: string }> {
  const values = Object.values(secret).map((v) => v ?? '');
  await assertDeliverable(exec, MONGODB_PROVIDER_ID);
  let foreignVersion: string | undefined;
  try {
    foreignVersion = await ensureMongosh(exec);
    await deps.ensureSkill(MONGODB_SKILL);
  } catch (e) {
    throw new Error(redact((e as Error).message, values));
  }
  await runEnable(exec, MONGODB_PROVIDER_ID, secret);

  let failure = '';
  try {
    const info = parseSkillInfo(await exec.run([...SKILL_INFO_ARGV], undefined, { timeoutMs: SKILL_INFO_TIMEOUT_MS }));
    if (!info) {
      failure = 'Switched on, but OpenClaw does not load the MongoDB skill: could not read the skill state';
    } else if (!info.eligible) {
      failure = `Switched on, but OpenClaw does not load the MongoDB skill: ${info.missing.length ? `missing ${info.missing.join(', ')}` : 'it is not eligible'}`;
    } else if (info.modelVisible === false) {
      (deps.warn ?? console.warn)('[credentials] the rev4a-mongodb skill is eligible but not shown to the model');
    }
  } catch (e) {
    const msg = (e as Error).message;
    if (isTimeout(msg)) {
      throw new Error('Switched on, but checking that OpenClaw loads the MongoDB skill timed out: retry the switch-on');
    }
    failure = `Switched on, but OpenClaw does not load the MongoDB skill: could not read the skill state (${lastLines(redact(msg, values), 2)})`;
  }
  if (failure) {
    const rollback = await runDisable(exec, MONGODB_PROVIDER_ID, values);
    throw new Error(redact(rollback.length ? `${failure}. Undoing it also failed: ${rollback.join('; ')}` : failure, values));
  }
  if (!foreignVersion) return {};
  const note = `Switched on, using the mongosh ${foreignVersion} already in the agent at ${MONGOSH_BIN} (not installed by Rev4a, so Rev4a does not update it)`;
  return { note: redact(note, values), foreignVersion: redact(foreignVersion, values) };
}
