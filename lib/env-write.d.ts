import type * as fs from 'node:fs';

/**
 * Atomically replace a .env file with mode 0600, keeping its owner and following a symlink.
 * Throws with the previous file untouched. Server-only.
 */
export function writeEnvFile(file: string, content: string, options?: {
  io?: Pick<typeof fs, 'lstatSync' | 'realpathSync' | 'statSync' | 'openSync' | 'fchmodSync' | 'fstatSync'
    | 'fchownSync' | 'writeFileSync' | 'fsyncSync' | 'closeSync' | 'renameSync' | 'unlinkSync'>;
  euid?: number;
}): void;
