export const TOKEN_MISMATCH = /gateway token mismatch/i;

// Match the prefix built by execFailure, even inside an authored error. Stderr
// can contain any separator or line break, so the entire remaining tail is unsafe.
const EXEC_OUTPUT = /\bdocker exec [^\s:]+: (?:timed out(?: or was killed \(exit 137\))?|exit (?:-?\d+|null|[A-Z][A-Z0-9_]*)|failed) — /;

function outputClassification(output: string): string {
  if (TOKEN_MISMATCH.test(output)) return 'gateway token mismatch';
  // The CLI can time out after the Gateway applied the change ("Gateway call timed out").
  // Callers that read the result back on /timed out/i (lib/credentials/native.ts,
  // mongodb.ts) must still see it. Not "timed out or was killed": that marker means a kill.
  if (/timed out/i.test(output)) return 'command timed out';
  return 'command output hidden';
}

export function withoutCommandOutput(message: string): string {
  const match = EXEC_OUTPUT.exec(message);
  if (!match) return message;
  const start = match.index + match[0].length;
  return message.slice(0, start) + outputClassification(message.slice(start));
}

// dockerExecWithInput can reject with bare stderr. Only its fixed messages
// can safely preserve their cause.
const INPUT_FAILURE = /^(?:Docker is not available|docker exec (?:timed out(?: or was killed \(exit 137\))? after \d{1,10}ms|output exceeded \d{1,10} bytes|exited with code (?:\d{1,3}|null)))$/;

export function withoutInputCommandOutput(container: string, message: string): string {
  if (INPUT_FAILURE.test(message)) return message;
  return `docker exec ${container}: failed — ${outputClassification(message)}`;
}

// The startup repair (lib/credentials/delivery.ts) selects rows on these two markers.
const TIMEOUT_KILL = /timed out or was killed|exit 137/i;

function repairMarkers(text: string): string[] {
  const markers: string[] = [];
  if (TOKEN_MISMATCH.test(text)) markers.push('gateway token mismatch');
  if (TIMEOUT_KILL.test(text)) markers.push('timed out or was killed');
  return markers;
}

/** Longest `last_error` kept in credentials.db. */
export const STORED_ERROR_MAX = 500;

/**
 * Cut an error to the stored length. A marker the startup repair selects on survives even when
 * the cut falls before it (a removal with several failed steps runs past the limit).
 */
export function storedErrorText(text: string): string {
  if (text.length <= STORED_ERROR_MAX) return text;
  const markers = repairMarkers(text);
  const tail = markers.length ? ` … (${markers.join(', ')})` : ' …';
  let cut = STORED_ERROR_MAX - tail.length;
  // Never split a surrogate pair: half of one is not valid text.
  if (/[\uDC00-\uDFFF]/.test(text[cut] ?? '')) cut -= 1;
  return text.slice(0, cut) + tail;
}

/**
 * What a `last_error` written before this release becomes. Those rows may hold raw CLI output
 * anywhere in the text (the stdin path stored bare stderr, with no prefix to find it by), so
 * nothing of them is kept but the markers the startup repair needs.
 */
export function legacyStoredErrorText(text: string): string {
  const markers = repairMarkers(text);
  const base = 'The last attempt failed; its details were hidden by an update. Try again to see the current error.';
  return markers.length ? `${base} (${markers.join(', ')})` : base;
}
