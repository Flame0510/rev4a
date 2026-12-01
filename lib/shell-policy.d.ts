export type ShellPolicy = Readonly<{
  layout: 'flow' | 'surface' | 'legacy';
  chrome: 'dashboard' | 'none';
  guarded: boolean;
  wizard: boolean;
  pulse: boolean;
}>;

export const shellPolicies: Readonly<Record<string, ShellPolicy>>;
export function getShellPolicy(pathname: string): ShellPolicy;
