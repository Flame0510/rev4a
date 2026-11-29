import { execFileSync } from 'child_process';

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
