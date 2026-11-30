export interface MacosRootFacts {
  platform: string;
  isRoot: boolean;
  sudoUser?: string | undefined;
  dataDir: string;
}

export function macosRootWarning(facts: MacosRootFacts): string[];
