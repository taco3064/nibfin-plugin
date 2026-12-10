import { filingClient } from '../filing/client.ts';
import { installationToken, type AppCredentials, type Failure } from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import type { Context, Env } from '../index.ts';
import { MAX_LEGACY_CHECKS } from '../notion/budget.ts';
import { isKeyPart, normalizeId } from '../notion/ids.ts';
import { listPage } from '../notion/workspace.ts';
import { eventTime, specUpdated, type ProposalEvent } from '../proposal/index.ts';
import { Budget } from '../settings/budget.ts';
import { notionTarget } from '../settings/store.ts';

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
  | 'app-config-missing'
  | 'proposal-filed'
  | 'proposal-failed'
  | 'notion-dispatch-failed'
  | 'notion-legacy-superseded'
  | 'notion-legacy-check-cut'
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
export function log(reason: Reason, event: string | null, details: Details = {}): void {
  console.log(JSON.stringify({ reason, event, ...details }));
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

/**
 * Whether a saved mapping of the page now files into the operator's repository, so that this route
 * leaves the event to it. A check that cannot be made leaves the route filing as before.
 */
async function superseded(env: Env, workspaceId: unknown, repository: string, event: ProposalEvent): Promise<boolean> {
  const { INSTALLATIONS, NOTION_WORKSPACES } = env;
  if (!INSTALLATIONS || !NOTION_WORKSPACES || !isKeyPart(workspaceId)) return false;
  const budget = new Budget(0, MAX_LEGACY_CHECKS + 1);
  const pageId = normalizeId(event.pageId);
  try {
    const entries = await listPage({ objects: NOTION_WORKSPACES, budget }, workspaceId, pageId, MAX_LEGACY_CHECKS + 1);
    if (entries.length > MAX_LEGACY_CHECKS) log('notion-legacy-check-cut', event.id);
    for (const { installationId, repositoryId } of entries.slice(0, MAX_LEGACY_CHECKS)) {
      const store = { objects: INSTALLATIONS, budget };
      const target = await notionTarget(installationId, store, repositoryId, workspaceId, pageId);
      if (target?.fullName.toLowerCase() === repository.toLowerCase()) return true;
    }
  } catch {
    return false;
  }
  return false;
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
  const filed = await specUpdated({ client: filingClient(token.data), repository, assignee, event });
  log(filed.decision === 'failed' ? 'proposal-failed' : 'proposal-filed', event.id, {
    decision: filed.decision,
    issue: filed.number ?? null,
    filing: filed.reason,
  });
}

/**
 * Receives the webhooks of the operator's own Notion connection, filing into the repository of the
 * Worker variables until a saved mapping takes it over. An accepted event is answered before GitHub
 * is called, so Notion does not send it again if filing then fails.
 */
export async function notion(request: Request, env: Env, ctx: Context): Promise<Response> {
  const payload = await signedEvent(request, env.NOTION_VERIFICATION_TOKEN);
  if (payload instanceof Response) return payload;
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
  const run = async () => {
    if (await superseded(env, payload.workspace_id, PROPOSAL_REPOSITORY, event)) return log('notion-legacy-superseded', id);
    await file({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, PROPOSAL_REPOSITORY, PROPOSAL_ASSIGNEE, event);
  };
  ctx.waitUntil(run());
  return reply(200);
}
