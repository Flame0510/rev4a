/**
 * Plain operations on openclaw.json values: merging the settings Rev4a guarantees into a config that
 * is about to be written, and checking that a patch is already in a config that was read back.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A copy of `current` with `patch` merged in: objects key by key, anything else (arrays too) replaced. */
export function mergeConfigValues(current: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = isPlainObject(current) ? { ...current } : {};
  for (const [key, value] of Object.entries(patch)) {
    next[key] = isPlainObject(value) ? mergeConfigValues(next[key], value) : value;
  }
  return next;
}

/**
 * Whether `config` carries every value of `patch`. Keys the patch does not name are ignored, because
 * OpenClaw may add its own; an array must have the same length, in the same order.
 */
export function configHasValues(config: unknown, patch: unknown): boolean {
  if (Array.isArray(patch)) {
    return Array.isArray(config) && config.length === patch.length
      && patch.every((value, index) => configHasValues(config[index], value));
  }
  if (isPlainObject(patch)) {
    return isPlainObject(config) && Object.entries(patch).every(([key, value]) =>
      Object.hasOwn(config, key) && configHasValues(config[key], value));
  }
  return Object.is(config, patch);
}
