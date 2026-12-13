/* What a Notion webhook is checked and read with, for the route in `notion-events.ts`. */
import { verifySignature } from '../github/webhook.ts';

/** The event types that report a change of a page. */
export const ACCEPTED = new Set(['page.content_updated', 'page.properties_updated']);
/** An event id that is safe inside a hidden HTML comment marker and a log line. */
export const EVENT_ID = /^[A-Za-z0-9-]{1,64}$/;
/** An event whose ids and property names take more than this many bytes is filed without its block ids. */
const MAX_EVENT_BYTES = 60_000;

type Reason =
  | 'notion-secret-missing'
  | 'notion-signature-invalid'
  | 'notion-body-invalid'
  | 'notion-ignored'
  | 'notion-dispatch-failed';

/**
 * Writes one JSON log line. Callers pass only fixed strings and event ids: never secrets, tokens,
 * signatures or request bodies.
 */
export function log(reason: Reason, event: string | null): void {
  console.log(JSON.stringify({ reason, event }));
}

export const reply = (status: number) => new Response(null, { status });
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Notion sends the verification token only to the endpoint, once, before any event can be signed.
 * Until the token is stored as a secret, the one body accepted is that handshake, and the token is
 * logged so that the operator can read it from the live log.
 */
function handshake(body: string): Response {
  const payload = parseJson(body);
  if (
    isObject(payload)
    && Object.keys(payload).length === 1
    && typeof payload.verification_token === 'string'
    && payload.verification_token
  ) {
    console.log(JSON.stringify({ reason: 'notion-verification-token', verification_token: payload.verification_token }));
    return reply(200);
  }
  log('notion-secret-missing', null);
  return reply(401);
}

/**
 * The ids of the changed blocks. They are dropped when the event's ids and property names are too
 * large, which keeps the Issue text within GitHub's size limit. The size is measured on the same
 * JSON that nibfin-e2e's Notion relay sends on, so that both drop the ids of the same events.
 */
export function blockIds(event: Record<string, unknown>, pageId: string): string[] {
  const data = isObject(event.data) ? event.data : {};
  const blocks = Array.isArray(data.updated_blocks) ? data.updated_blocks : [];
  const properties = Array.isArray(data.updated_properties) ? data.updated_properties : [];
  const ids = blocks.flatMap((block) => (isObject(block) && typeof block.id === 'string' ? [block.id] : []));
  const measured = JSON.stringify({
    event_type: 'proposal-updated',
    client_payload: {
      event_id: event.id,
      type: event.type,
      timestamp: event.timestamp,
      page_id: pageId,
      attempt_number: typeof event.attempt_number === 'number' ? event.attempt_number : null,
      block_ids: ids,
      updated_properties: properties.filter((property) => typeof property === 'string'),
    },
  });
  return new TextEncoder().encode(measured).length > MAX_EVENT_BYTES ? [] : ids;
}

/** A signed event with the fields every one carries. */
export type Payload = Record<string, unknown> & {
  id: string;
  type: string;
  timestamp: string;
  entity: Record<string, unknown>;
};

/**
 * The event of a webhook signed with `token`, or the answer when there is none to act on. While
 * `token` is unset only the handshake is accepted, and nothing in a body is parsed before its
 * signature verifies.
 */
export async function signedEvent(request: Request, token: string | undefined): Promise<Payload | Response> {
  const body = await request.text();
  if (!token) return handshake(body);
  const signature = request.headers.get('X-Notion-Signature');
  if (!await verifySignature(token, body, signature)) {
    log('notion-signature-invalid', null);
    return reply(401);
  }

  const payload = parseJson(body);
  if (
    !isObject(payload)
    || typeof payload.id !== 'string'
    || typeof payload.type !== 'string'
    || typeof payload.timestamp !== 'string'
    || !isObject(payload.entity)
  ) {
    log('notion-body-invalid', null);
    return reply(400);
  }
  return payload as Payload;
}
