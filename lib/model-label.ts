/** Distinguish bare subscription references from the same model routed through the paid proxy. */
export function modelLabel(ref: string): string {
  if (ref.startsWith('openai/')) return `${ref.slice('openai/'.length)} · ChatGPT`;
  if (ref.startsWith('anthropic/')) return `${ref.slice('anthropic/'.length)} · Claude`;
  return ref.replace(/^rev4a\//, '');
}
