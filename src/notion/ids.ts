/* Notion ids as text: the one form they are stored and compared in, and the checks on them. */

/** A page or block id: 32 hex digits, with or without hyphens. */
const OBJECT_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
/** A workspace or bot id that is safe inside a storage key. */
const KEY_PART = /^[A-Za-z0-9-]{1,64}$/;

export const normalizeId = (id: string) => id.replace(/-/g, '').toLowerCase();

export const isObjectId = (id: string) => OBJECT_ID.test(id);

export const isKeyPart = (value: unknown): value is string => typeof value === 'string' && KEY_PART.test(value);

/**
 * The normalized page id of a Notion page URL or id, or null. A link to a page opened over a
 * database names it in `p`; otherwise the id ends the address, before its query and fragment.
 */
export function pageIdOf(text: string): string | null {
  const [address = ''] = text.trim().split(/[?#]/, 1);
  const peeked = /[?&]p=([0-9a-f-]+)/i.exec(text)?.[1];
  const found = /(?:^|[^0-9a-f])([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})\/?$/i
    .exec(peeked ?? address)?.[1];
  return found ? normalizeId(found) : null;
}
