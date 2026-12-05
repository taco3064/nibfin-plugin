import { filingClient } from '../filing/index.ts';
import { installationToken, type AppCredentials, type Failure } from '../github/app.ts';
import type { Context, Env } from '../index.ts';
import { fileSentryIssue, type Delivery, type Outcome } from '../sentry/file.ts';
import { buildPayload, isRecord } from '../sentry/payload.ts';
import { signatureValid } from '../sentry/signature.ts';

/** What `Request-ID` must look like before it may enter the delivery's hidden marker. */
const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

type Line = {
  reason:
    | 'sentry-secret-missing'
    | 'app-config-missing'
    | 'sentry-filed'
    | 'sentry-daily-cap'
    | 'sentry-filing-failed'
    | Failure['reason'];
  requestId: string | null;
  shortId?: string;
  step?: string | null;
  status?: number | null;
  decision?: Outcome['decision'];
  issue?: number;
  verified?: boolean;
};

/**
 * Writes one JSON log line. Callers pass only fixed strings, statuses and event
 * identifiers: never secrets, tokens, signatures, bodies or error messages.
 */
function log({ reason, requestId, shortId, step, status, decision, issue, verified }: Line): void {
  console.log(JSON.stringify({
    reason,
    step: step ?? null,
    status: status ?? null,
    decision: decision ?? null,
    issue: issue ?? null,
    shortId: shortId ?? null,
    requestId,
    verified: verified ?? null,
  }));
}

/** The status in a failed GitHub call's message, which names only the call and the status. */
function failedStatus(reason: string): number | null {
  const status = /^GitHub (?:GET|POST) \S+ returned (\d{3})$/.exec(reason)?.[1];
  return status ? Number(status) : null;
}

/** Files the delivery in `target` and logs how it ended. A failure drops the event. */
async function file(
  credentials: AppCredentials,
  delivery: Omit<Delivery, 'client'>,
): Promise<void> {
  const event = { requestId: delivery.requestId, shortId: delivery.issue.shortId };
  const token = await installationToken(credentials, delivery.target);
  if (!token.ok) return log({ ...event, reason: token.reason, step: token.step, status: token.status });
  const { decision, number, verified, reason } = await fileSentryIssue({ ...delivery, client: filingClient(token.data) });
  const done = { ...event, decision, issue: number, verified };
  if (decision === 'failed') {
    return log({ ...done, reason: 'sentry-filing-failed', step: 'filing', status: failedStatus(reason) });
  }
  log({ ...done, reason: decision === 'daily cap reached' ? 'sentry-daily-cap' : 'sentry-filed' });
}

/**
 * Receives the Sentry internal integration's webhooks. Nothing in the body is parsed or acted on
 * before its signature verifies, and no call is made before the answer, which Sentry expects
 * within one second.
 */
export async function sentry(request: Request, env: Env, ctx: Context): Promise<Response> {
  const receivedAt = Date.now();
  const requestId = request.headers.get('Request-ID');
  const { SENTRY_CLIENT_SECRET, SENTRY_PROJECT_SLUG, SENTRY_TARGET, SENTRY_API_TOKEN } = env;
  if (!SENTRY_CLIENT_SECRET) {
    // The request is unauthenticated here, so none of its headers are logged.
    log({ reason: 'sentry-secret-missing', requestId: null });
    return new Response('not configured', { status: 401 });
  }
  const raw = await request.arrayBuffer();
  if (!await signatureValid(SENTRY_CLIENT_SECRET, request.headers.get('Sentry-Hook-Signature'), raw)) {
    return new Response('invalid signature', { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return new Response('invalid JSON', { status: 400 });
  }
  if (!isRecord(payload)) return new Response('invalid body', { status: 400 });
  // Other resources (installation, event_alert, …) carry other bodies.
  if (request.headers.get('Sentry-Hook-Resource') !== 'issue') return new Response('ignored');
  const { action, data } = payload;
  if (typeof action !== 'string' || !isRecord(data) || !isRecord(data.issue)) {
    return new Response('invalid body', { status: 400 });
  }
  if (action !== 'created' && action !== 'unresolved') return new Response('ignored');
  const project = isRecord(data.issue.project) ? data.issue.project.slug : undefined;
  if (!SENTRY_PROJECT_SLUG || project !== SENTRY_PROJECT_SLUG) return new Response('ignored');
  const issue = buildPayload(action, data.issue);
  if (!issue) return new Response('invalid issue fields', { status: 400 });
  if (!requestId || !REQUEST_ID.test(requestId)) return new Response('invalid Request-ID', { status: 400 });

  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !SENTRY_TARGET || !REPOSITORY.test(SENTRY_TARGET)) {
    log({ reason: 'app-config-missing', requestId, shortId: issue.shortId });
    return new Response('dropped');
  }
  ctx.waitUntil(file(
    { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY },
    { target: SENTRY_TARGET, sentryToken: SENTRY_API_TOKEN, requestId, receivedAt, issue },
  ));
  return new Response('accepted');
}
