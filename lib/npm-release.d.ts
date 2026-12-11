export const REGISTRY: 'https://registry.npmjs.org';

export type TarballStatus = 'ready' | 'missing' | 'unknown';

interface CheckOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface WaitOptions extends CheckOptions {
  attempts?: number;
  intervalMs?: number;
  sleep?: (intervalMs: number) => void | Promise<void>;
  onWait?: (wait: { attempt: number; attempts: number; intervalMs: number }) => void;
}

export function checkTarball(name: string, version: string, opts?: CheckOptions): Promise<TarballStatus>;
export function waitForTarball(name: string, version: string, opts?: WaitOptions): Promise<TarballStatus>;
export function updateOffer(versions: {
  installed: string | null;
  latest: string | null;
  tarball: TarballStatus;
}): { updateAvailable: boolean; publishing: boolean };
