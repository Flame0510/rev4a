import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** Rule for a container name taken from a request body. */
export const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** A Rev4a-authored message safe to show to the operator. */
export class ContainerConfigError extends Error {}

export const ATOMIC_WRITE_SCRIPT = `set -e
# Keep trailing newlines in path components through command substitution.
d=$(dirname -- "$1" && printf .)
d=\${d%??}
if [ "$3" = 1 ]; then mkdir -p -- "$d"; fi
if [ -L "$1" ]; then
  echo 'target is a symlink' >&2
  exit 1
fi
mode=600
if [ -e "$1" ]; then
  if [ ! -f "$1" ]; then
    echo 'target is not a regular file' >&2
    exit 1
  fi
  mode=$(stat -c %a -- "$1" 2>/dev/null || stat -f %Lp -- "$1")
fi
name=$(basename -- "$1" && printf .)
name=\${name%??}
t=$(mktemp -- "$d/.$name.XXXXXX")
trap 'rm -f -- "$t"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$t"
# A host-side timeout can kill the Docker CLI. Then cat sees EOF and can exit 0
# with a partial file, so check the number of bytes before replacing the target.
bytes=$(wc -c < "$t")
if ! [ "$bytes" -eq "$2" ]; then
  printf 'incomplete write: got %d of %s bytes\\n' "$bytes" "$2" >&2
  exit 1
fi
chmod "$mode" "$t"
mv -f -- "$t" "$1"
trap - EXIT HUP INT TERM
`;

export function atomicWriteArgv(path: string, expectedBytes: number, opts?: { mkdir?: boolean }): string[] {
  return ['sh', '-c', ATOMIC_WRITE_SCRIPT, 'sh', path, String(expectedBytes), opts?.mkdir ? '1' : '0'];
}

export function writeContainerFileAtomic(
  container: string,
  path: string,
  content: string,
  opts?: { timeoutMs?: number; mkdir?: boolean },
): void {
  if (!CONTAINER_NAME_RE.test(container)) throw new ContainerConfigError('Invalid container name');
  // An empty agent file is never a valid write here (OpenClaw skips an empty config): refuse it
  // before Docker, so a future caller that forgets its own guard cannot install one.
  if (content.length === 0) throw new ContainerConfigError('Refusing to write an empty file');
  try {
    execFileSync('docker', ['exec', '-i', container, ...atomicWriteArgv(path, Buffer.byteLength(content, 'utf8'), opts)], {
      input: content,
      timeout: opts?.timeoutMs ?? 15000,
      maxBuffer: 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    const { stderr, status, code, signal } = e as { stderr?: Buffer | string; status?: number; code?: string; signal?: string };
    // Keep stderr, the exit status and whether it timed out. The original error can carry captured output.
    const fallback = code === 'ETIMEDOUT' ? 'Docker file write timed out' : 'Docker file write failed';
    throw Object.assign(new Error(stderr?.toString().trim() || fallback), { status, code, signal });
  }
}

/** How long after the deadline's SIGTERM a Docker client still running is killed with SIGKILL. */
const FORCE_KILL_GRACE_MS = 5_000;

export async function writeContainerFileAtomicAsync(
  container: string,
  path: string,
  content: string,
  opts?: { timeoutMs?: number; mkdir?: boolean },
): Promise<void> {
  if (!CONTAINER_NAME_RE.test(container)) throw new ContainerConfigError('Invalid container name');
  if (content.length === 0) throw new ContainerConfigError('Refusing to write an empty file');

  const timeoutMs = opts?.timeoutMs ?? 15000;
  let forceKill: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = execFileAsync('docker', ['exec', '-i', container, ...atomicWriteArgv(path, Buffer.byteLength(content, 'utf8'), opts)], {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const { child } = pending;
    // The deadline sends SIGTERM. The caller holds the agent's config lock while it waits, and
    // waiting for the exit is what keeps a late write from landing after a newer one; a client
    // that ignores SIGTERM is killed outright a little later, so the wait stays bounded.
    forceKill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, timeoutMs + FORCE_KILL_GRACE_MS);
    forceKill.unref?.();
    // Docker can close stdin before accepting the write. Use its exit result for the error.
    child.stdin!.on('error', () => {});
    child.stdin!.end(content);
    const { stderr } = await pending;
    clearTimeout(forceKill);
    // The Docker client may handle the deadline's SIGTERM and exit 0.
    if (child.killed) throw { stderr, killed: true, code: 0, signal: child.signalCode };
  } catch (e) {
    clearTimeout(forceKill);
    const err = e as { stderr?: string; code?: number | string | null; signal?: string | null; killed?: boolean };
    const timedOut = err.code === 'ETIMEDOUT' || (err.killed && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    const status = typeof err.code === 'number' ? err.code : null;
    const code = timedOut ? 'ETIMEDOUT' : typeof err.code === 'string' ? err.code : undefined;
    const fallback = timedOut ? 'Docker file write timed out' : 'Docker file write failed';
    throw Object.assign(new Error(err.stderr?.trim() || fallback), { status, code, signal: err.signal });
  }
}
