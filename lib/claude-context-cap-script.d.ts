export interface ClaudeContextModelRow extends Record<string, unknown> {
  id: string;
  name: string;
  contextTokens?: number;
}

export interface ClaudeContextCatalogModel {
  id: string;
  name: string;
  contextWindow: number;
}

export interface ClaudeContextRead {
  version: string | null;
  claude: boolean | null;
  mode: 'merge' | 'replace' | null;
  hasInclude: boolean;
  anthropic: { models?: ClaudeContextModelRow[] } | 'invalid-shape' | 'custom-fields' | null;
  catalogue: ClaudeContextCatalogModel[] | null;
}

/** Fixed node -e source. The first argument is the map of adapter versions to manifest paths. */
export const CLAUDE_CONTEXT_CAP_SCRIPT: string;
