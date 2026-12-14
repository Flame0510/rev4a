import { execFile } from 'child_process';

interface DockerCliOptions {
  timeoutMs: number;
  /** Bytes of stdout kept; more than this rejects with {@link isOutputTooLarge}. */
  maxBuffer?: number;
}

function run(args: string[], opts: DockerCliOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, {
      encoding: 'buffer',
      timeout: opts.timeoutMs,
      maxBuffer: opts.maxBuffer ?? 1024 * 1024,
      // The Docker client can answer SIGTERM with exit 0, which would pass a cut-off read as complete.
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => (error
      // The callback form leaves the output off the error: keep it there for callers that read stderr
      // ("No such object") or partial stdout.
      ? reject(Object.assign(error, { stdout, stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : stderr }))
      : resolve(stdout)));
  });
}

/**
 * One short `docker` CLI read on the host, without blocking the server. Arguments go as argv, never
 * through a shell. Only for reads: at the deadline the client is killed, not what it started.
 * Commands inside a container use lib/docker-exec.ts, which also stops them there.
 */
export async function dockerRead(args: string[], opts: DockerCliOptions): Promise<string> {
  return (await run(args, opts)).toString('utf8');
}

/** {@link dockerRead} for content that may not be text: the bytes as they are. */
export function dockerReadBytes(args: string[], opts: DockerCliOptions): Promise<Buffer> {
  return run(args, opts);
}

/** Whether a read failed because the output went over `maxBuffer`. */
export function isOutputTooLarge(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}
