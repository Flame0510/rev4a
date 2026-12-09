import type * as fs from 'node:fs/promises';
import type { withFileDirectoryLock } from './file-lock.js';

type Reader = Pick<typeof fs, 'lstat' | 'readFile'>;
interface PublicPortsDependencies {
  io: Reader & Pick<typeof fs, 'open' | 'rename' | 'unlink'>;
  withLock: typeof withFileDirectoryLock;
  warn?: (message: string) => void;
  atomicWrite: (io: PublicPortsDependencies['io'], file: string, text: string, mode: number) => Promise<void>;
}

export const PUBLIC_PORTS_FILE: 'domain-public-ports.json';
export function isDevContainerPort(value: unknown): value is number;
export function readDomainPublicPorts(dataDir: string, io?: Reader, warn?: (message: string) => void): Promise<Map<string, Set<number>>>;
export function setDomainPortSignIn(dataDir: string, lockFile: string, agentId: string, containerPort: number,
  requireSignIn: boolean, deps: PublicPortsDependencies): Promise<boolean>;
export function removeDomainPublicPorts(dataDir: string, lockFile: string, agentId: string,
  deps: PublicPortsDependencies, domainEnabled: boolean): Promise<void>;
