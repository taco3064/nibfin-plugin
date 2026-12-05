import { filingClient } from '../filing/client.ts';
import { installationToken, type AppCredentials, type Failure } from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import type { Context, Env } from '../index.ts';
import { eventTime, proposalUpdated, type ProposalEvent } from '../proposal/index.ts';

/** The event types that report a change of a page. */
const ACCEPTED = new Set(['page.content_updated', 'page.properties_updated']);
/** An event id that is safe inside a hidden HTML comment marker and a log line. */
const EVENT_ID = /^[A-Za-z0-9-]{1,64}$/;
/** An event whose ids and property names take more than this many bytes is filed without its block ids. */
const MAX_EVENT_BYTES = 60_000;

type Reason =
  | 'notion-secret-missing'
  | 'notion-signature-invalid'
  | 'notion-body-invalid'
  | 'notion-ignored'
  | 'app-config-missing'
  | 'proposal-filed'
  | 'proposal-failed'
  | Failure['reason'];

type Details = {
  step?: Failure['step'];
  status?: number | null;
  decision?: string;
  issue?: number | null;
  /** The filing's own explanation: call names, statuses and Issue numbers. */
  filing?: string;
};

/**
 * Writes one JSON log line. Callers pass only fixed strings, statuses, event ids and filing
 * results: never secrets, tokens, signatures or request bodies.
 */
function log(reason: Reason, event: string | null, details: Details = {}): void {
  console.log(JSON.stringify({ reason, event, ...details }));
}

const reply = (status: number) => new Response(null, { status });
const normalizeId = (id: string) => id.replace(/-/g, '').toLowerCase();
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
function blockIds(event: Record<string, unknown>, pageId: string): string[] {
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

/** Files the event in `repository`. A failure is logged and the event dropped. */
async function file(
  credentials: AppCredentials,
  repository: string,
  assignee: string,
  event: ProposalEvent,
): Promise<void> {
  const token = await installationToken(credentials, repository);
  if (!token.ok) return log(token.reason, event.id, { step: token.step, status: token.status });
  const filed = await proposalUpdated({ client: filingClient(token.data), repository, assignee, event });
  log(filed.decision === 'failed' ? 'proposal-failed' : 'proposal-filed', event.id, {
    decision: filed.decision,
    issue: filed.number ?? null,
    filing: filed.reason,
  });
}

/**
 * Receives Notion webhooks. Apart from the handshake, nothing in the body is parsed or acted on
 * before its signature verifies. An accepted event is answered before GitHub is called, so Notion
 * does not send it again if filing then fails.
 */
export async function notion(request: Request, env: Env, ctx: Context): Promise<Response> {
  const body = await request.text();
  if (!env.NOTION_VERIFICATION_TOKEN) return handshake(body);
  const signature = request.headers.get('X-Notion-Signature');
  if (!await verifySignature(env.NOTION_VERIFICATION_TOKEN, body, signature)) {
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
  const id = EVENT_ID.test(payload.id) ? payload.id : null;
  const { NOTION_PAGE_ID, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, PROPOSAL_REPOSITORY, PROPOSAL_ASSIGNEE } = env;
  if (!NOTION_PAGE_ID) {
    log('app-config-missing', id);
    return reply(200);
  }
  const { type, entity } = payload;
  if (
    !ACCEPTED.has(type)
    || entity.type !== 'page'
    || typeof entity.id !== 'string'
    || normalizeId(entity.id) !== normalizeId(NOTION_PAGE_ID)
  ) {
    log('notion-ignored', id);
    return reply(200);
  }
  const timestamp = eventTime(payload.timestamp);
  if (!id || !timestamp) {
    log('notion-body-invalid', id);
    return reply(400);
  }
  if (
    !GITHUB_APP_ID
    || !GITHUB_APP_PRIVATE_KEY
    || !PROPOSAL_ASSIGNEE
    || !PROPOSAL_REPOSITORY
    || !/^[\w.-]+\/[\w.-]+$/.test(PROPOSAL_REPOSITORY)
  ) {
    log('app-config-missing', id);
    return reply(200);
  }
  const event = { id, pageId: entity.id, blockIds: blockIds(payload, entity.id), timestamp };
  ctx.waitUntil(file({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, PROPOSAL_REPOSITORY, PROPOSAL_ASSIGNEE, event));
  return reply(200);
}
