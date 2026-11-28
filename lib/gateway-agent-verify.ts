interface StoredModel {
  primary?: unknown;
  fallbacks?: unknown;
}

interface ExpectedModel {
  primary: string;
  fallbacks: string[];
}

interface StoredAgentConfig {
  agents?: {
    defaults?: { model?: StoredModel };
    list?: { id?: unknown; model?: StoredModel }[];
  };
}

function matchesModel(model: StoredModel | undefined, expected: ExpectedModel): boolean {
  if (model?.primary !== expected.primary) return false;
  // An empty list may be dropped by a later rewrite of the file: missing reads as [].
  const fallbacks = model.fallbacks === undefined ? [] : model.fallbacks;
  return Array.isArray(fallbacks) && fallbacks.length === expected.fallbacks.length
    && fallbacks.every((fallback, index) => fallback === expected.fallbacks[index]);
}

/** Check the model fields written by PUT against a fresh read of openclaw.json. */
export function modelWriteVerified(
  raw: string,
  expected: ExpectedModel & { main?: ExpectedModel },
): boolean {
  let config: StoredAgentConfig | null;
  try {
    config = JSON.parse(raw);
  } catch {
    return false;
  }

  const agents = config?.agents;
  if (!matchesModel(agents?.defaults?.model, expected)) return false;

  if (!expected.main) return true;
  const main = Array.isArray(agents?.list) ? agents.list.find((entry) => entry?.id === 'main') : undefined;
  return matchesModel(main?.model, expected.main);
}
