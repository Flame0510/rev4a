/**
 * Writing a skill file inside an agent container.
 *
 * The command is a fixed script; the path is a positional argument and the content goes
 * through stdin, so nothing the caller sends is ever part of a shell string (on the host or in
 * the container). The container name is checked separately, before it reaches docker.
 */

import { atomicWriteArgv } from './container-file-write';

export { CONTAINER_NAME_RE } from './container-file-write';

/** The argv that atomically writes stdin to `path` and creates its directory if needed. */
export function containerSkillWriteArgv(path: string, expectedBytes: number): string[] {
  return atomicWriteArgv(path, expectedBytes, { mkdir: true });
}
