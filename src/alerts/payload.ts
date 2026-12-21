/*
 * How the alert parsers read a payload: every value is untrusted until one of these has taken it.
 */

/** The longest text of one value, so that a request holds many alerts. */
const MAX_TEXT = 500;

/** The fields of `value` when it is an object, else none. */
export const fields = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});

/** `value` as one line of text, or null when it says nothing. */
export function oneLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Control characters and line separators would start a line of the request.
  const line = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim().slice(0, MAX_TEXT).trim();
  return line || null;
}

export const linkOf = (value: unknown): string | null =>
  (typeof value === 'string' && value.length <= MAX_TEXT && /^https:\/\/github\.com\/[^\s<>`]*$/.test(value) ? value : null);

export const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
