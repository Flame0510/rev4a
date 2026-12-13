/**
 * Set aside an `auth-profiles.json` that OpenClaw did not import.
 *
 * Supported releases keep logins in SQLite. A file left from an older release is imported and renamed
 * by OpenClaw's doctor, which the entrypoint runs before the Gateway when the version changed. If that
 * run failed or was not due, the file stays and OpenClaw can refuse to work until it is gone ("requires
 * legacy credential migration"): every reply fails on 2026.9.3, and on 2026.12.3 the Gateway of an
 * agent with logins stops during startup, so the container restarts in a loop.
 *
 * Sync All used to delete the file, which lost the login. Renaming it frees the agent in the same way
 * at its next restart, and keeps the data. It waits only for the entrypoint and doctor to end: a ready
 * Gateway cannot be the condition, because the file itself can keep it from getting ready. The check
 * and the rename are one command inside the container, so a restart in between ends both.
 *
 * OpenClaw's `models.json` needs nothing: no supported release reads provider settings from it
 * (checked on 2026.9.3, 2026.9.9, 2026.10.10 and 2026.12.3).
 */
import { dockerExec } from '@/lib/docker-exec';

export const LEGACY_AUTH_FILE = '/root/.openclaw/agents/main/agent/auth-profiles.json';

/**
 * $1 the file, $2 its new name, $3 the proc folder. The entrypoint is a bash script that ends by
 * becoming the Gateway: while it runs, the second argument of its process is its path. The init process
 * and this script carry the same words in other positions. A doctor run by hand is seen only while its
 * process still shows its arguments; the rename then makes it ask for another run, and loses nothing.
 */
const SET_ASIDE_SCRIPT = `
[ -f "$1" ] || { echo absent; exit 0; }
for p in "$3"/[0-9]*/cmdline; do
  args=$({ tr '\\0' '\\n' < "$p" | sed -n '2,3p'; } 2>/dev/null)
  case "$args" in
    /agent-entrypoint.sh | /agent-entrypoint.sh[!a-zA-Z0-9]* | *[!a-zA-Z0-9]doctor) echo starting; exit 0 ;;
  esac
done
if mv -n "$1" "$2" && [ ! -e "$1" ] && [ -e "$2" ]; then echo moved; else echo kept; fi
`;

/** `absent`: no such file. `deferred`: the agent is starting; the next sync looks again. `failed`: logged. */
export type LegacyAuthOutcome = 'absent' | 'deferred' | 'set-aside' | 'failed';

/** Best effort, never throws. The caller runs it on a running agent with a supported version. */
export async function setAsideLegacyAuthFile(container: string, now: number = Date.now()): Promise<LegacyAuthOutcome> {
  const kept = `${LEGACY_AUTH_FILE}.rev4a-${now}`;
  let answer: string;
  try {
    // Strict: a Docker client stopped at the deadline can exit 0 with no output.
    answer = (await dockerExec(container, ['sh', '-c', SET_ASIDE_SCRIPT, 'sh', LEGACY_AUTH_FILE, kept, '/proc'], {
      timeoutMs: 5000, rejectOnHostTimeout: true,
    })).trim();
  } catch {
    answer = ''; // The command's own error is left out of the log: it can carry container output.
  }
  switch (answer) {
    case 'absent': return 'absent';
    case 'starting':
      console.log(`[rev4a] ${container}: found an auth-profiles.json OpenClaw may still be importing; if the agent does not work once it has started, use Sync All Agents`);
      return 'deferred';
    case 'moved':
      console.log(`[rev4a] ${container}: OpenClaw had not imported auth-profiles.json, which can stop the agent from working; kept as ${kept}. If the agent does not reply, restart it; if a login is missing, sign in again`);
      return 'set-aside';
    default:
      console.warn(`[rev4a] ${container}: could not check for or set aside a leftover auth-profiles.json; the next provider sync tries again`);
      return 'failed';
  }
}
