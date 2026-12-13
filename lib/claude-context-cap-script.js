'use strict';

const CONFIG_PATH = '/root/.openclaw/openclaw.json';
const PACKAGE_PATH = '/usr/local/lib/node_modules/openclaw/package.json';

// Keep the pure reader's source literal so bundling cannot rename or shorten anything in node -e.
const READ_CONTEXT_CAP_SRC = String.raw`function (config, version, manifest) {
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const routeModels = config?.agents?.defaults?.models;
  // Same rule as claudeRuleFromConfigText in claude-cli-label.js.
  const claude = isObject(config)
    ? isObject(routeModels) && routeModels['anthropic/*']?.agentRuntime?.id === 'claude-cli'
    : null;
  const models = config?.models;
  const providers = models?.providers;
  const provider = providers?.anthropic;
  const pending = [config];
  let hasInclude = false;
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object') continue;
    if (Object.hasOwn(value, '$include')) {
      hasInclude = true;
      break;
    }
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === 'object') pending.push(child);
    }
  }

  let anthropic = null;
  // Only whitelisted model metadata may cross the exec boundary or be sent back in a patch.
  const modelFields = new Set([
    'id', 'name', 'api', 'reasoning', 'input', 'cost', 'contextWindow', 'contextTokens', 'maxTokens', 'compat',
  ]);
  const costFields = new Set(['input', 'output', 'cacheRead', 'cacheWrite']);
  const compatibilityFlags = new Set([
    'supportsStore', 'supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming',
    'supportsStrictMode', 'supportsTools', 'requiresToolResultName', 'requiresAssistantAfterToolResult',
    'requiresThinkingAsText', 'requiresMistralToolIds',
  ]);
  const hasCustomFields = (row) => isObject(row) && (
    Object.keys(row).some((key) => !modelFields.has(key))
    || (isObject(row.cost) && Object.keys(row.cost).some((key) => !costFields.has(key)))
    || (isObject(row.compat) && Object.keys(row.compat).some((key) =>
      key !== 'maxTokensField' && !compatibilityFlags.has(key))));
  const safeCompat = (value) => isObject(value) && Object.entries(value).every(([key, field]) =>
    key === 'maxTokensField' ? ['max_tokens', 'max_completion_tokens'].includes(field) : typeof field === 'boolean');
  const safeRow = (row) => isObject(row) && typeof row.id === 'string' && typeof row.name === 'string'
    && (row.api === undefined || typeof row.api === 'string')
    && (row.reasoning === undefined || typeof row.reasoning === 'boolean')
    && (row.input === undefined || (Array.isArray(row.input) && row.input.every((value) => typeof value === 'string')))
    && (row.cost === undefined || (isObject(row.cost) && Object.values(row.cost).every(Number.isFinite)))
    && ['contextWindow', 'contextTokens', 'maxTokens'].every((key) => row[key] === undefined || Number.isFinite(row[key]))
    && (row.compat === undefined || safeCompat(row.compat));
  if (!hasInclude) {
    const modelRows = provider?.models;
    if ((models !== undefined && !isObject(models))
        || (providers !== undefined && !isObject(providers))
        || (provider !== undefined && !isObject(provider))
        || (modelRows !== undefined && !Array.isArray(modelRows))) {
      anthropic = 'invalid-shape';
    } else if (modelRows?.some(hasCustomFields)) {
      anthropic = 'custom-fields';
    } else if (modelRows && !modelRows.every(safeRow)) {
      anthropic = 'invalid-shape';
    } else if (provider !== undefined) {
      anthropic = { models: modelRows };
    }
  }

  let catalogue = null;
  const rows = manifest?.modelCatalog?.providers?.anthropic?.models;
  if (Array.isArray(rows) && rows.length > 0 && rows.every((row) =>
    typeof row?.id === 'string' && row.id && typeof row.name === 'string' && row.name
    && Number.isFinite(row.contextWindow) && row.contextWindow > 0)) {
    catalogue = rows.map(({ id, name, contextWindow }) => ({ id, name, contextWindow }));
  }
  return { version, claude, mode: models?.mode === 'replace' ? 'replace' : models?.mode === 'merge' ? 'merge' : null,
    hasInclude, anthropic, catalogue };
}`;

// argv[1] is the adapter's version-to-path map. The two optional paths let tests
// execute this exact source against fixtures.
const CLAUDE_CONTEXT_CAP_SCRIPT = `
const fs = require('node:fs');
const readContextCap = (${READ_CONTEXT_CAP_SRC});
const readJson = (path) => {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch { return null; }
};
const [paths, configPath = ${JSON.stringify(CONFIG_PATH)}, packagePath = ${JSON.stringify(PACKAGE_PATH)}] = process.argv.slice(1);
const packagedVersion = readJson(packagePath)?.version;
const version = typeof packagedVersion === 'string' && /^[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(?:[-+][A-Za-z0-9_.-]+)?$/.test(packagedVersion)
  ? packagedVersion : null;
const catalogPaths = JSON.parse(paths);
const manifest = version && Object.hasOwn(catalogPaths, version) ? readJson(catalogPaths[version]) : null;
const result = readContextCap(readJson(configPath), version, manifest);
// A JSON5 config (comments, unquoted keys) does not parse here; an include in it must still read as one.
let rawConfig = '';
try { rawConfig = fs.readFileSync(configPath, 'utf8'); } catch {}
if (rawConfig.includes('$include')) result.hasInclude = true;
process.stdout.write(JSON.stringify(result) + '\\n');
`;

module.exports = { CLAUDE_CONTEXT_CAP_SCRIPT };
