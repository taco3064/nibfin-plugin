import { filingClient } from '../filing/index.ts';
import { installationToken, type AppCredentials, type Failure } from '../github/app.ts';
import type { Context, Env } from '../index.ts';
import type { SentryConnection } from '../sentry/connection.ts';
import { ASSIGNEE, fileSentryIssue, type Delivery, type Outcome } from '../sentry/file.ts';
import { buildPayload, isRecord, type SentryIssue } from '../sentry/payload.ts';
import { signatureValid } from '../sentry/signature.ts';
import { LEGACY_VERIFICATION, type VerifyConfig } from '../sentry/verify.ts';
import { Budget } from '../settings/budget.ts';
import { setterAdminToken } from '../settings/mapping.ts';
import { getRepositories, type ObjectNamespace, type RepositoryEntry } from '../settings/store.ts';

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
    | 'sentry-store-failed'
    | 'sentry-connection-inactive'
    | Failure['reason'];
  requestId: string | null;
  /** The connection the line is about; absent for the integration of the Worker's variables. */
  installation?: number;
  repository?: number;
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
function log({ reason, requestId, installation, repository, shortId, step, status, decision, issue, verified }: Line): void {
  console.log(JSON.stringify({
    reason,
    step: step ?? null,
    status: status ?? null,
    decision: decision ?? null,
    issue: issue ?? null,
    shortId: shortId ?? null,
    requestId,
    verified: verified ?? null,
    // Left out of the line when undefined.
    installation,
    repository,
  }));
}

/** The status in a failed GitHub call's message, which names only the call and the status. */
function failedStatus(reason: string): number | null {
  const status = /^GitHub (?:GET|POST) \S+ returned (\d{3})$/.exec(reason)?.[1];
  return status ? Number(status) : null;
}

type Ids = { installation: number; repository: number };

/** What a log line says about a delivery, before it is known how it ended. */
type Event = Partial<Ids> & { requestId: string; shortId: string };

/** Files the delivery with `token` and logs how it ended. A failure drops the event. */
async function fileWith(token: string, delivery: Omit<Delivery, 'client'>, event: Event): Promise<void> {
  const { decision, number, verified, reason } = await fileSentryIssue({ ...delivery, client: filingClient(token) });
  const done = { ...event, decision, issue: number, verified };
  if (decision === 'failed') {
    return log({ ...done, reason: 'sentry-filing-failed', step: 'filing', status: failedStatus(reason) });
  }
  log({ ...done, reason: decision === 'daily cap reached' ? 'sentry-daily-cap' : 'sentry-filed' });
}

/** Files a delivery of the integration set in the Worker's variables. */
async function fileFromVariables(credentials: AppCredentials, delivery: Omit<Delivery, 'client'>): Promise<void> {
  const event = { requestId: delivery.requestId, shortId: delivery.issue.shortId };
  const token = await installationToken(credentials, delivery.target);
  if (!token.ok) return log({ ...event, reason: token.reason, step: token.step, status: token.status });
  await fileWith(token.data, delivery, event);
}

type Connection = { fullName: string; connection: SentryConnection };

function verificationOf({ organization, region, apiToken, verification }: SentryConnection): VerifyConfig | undefined {
  return apiToken && verification ? { ...verification, token: apiToken, organization, region } : undefined;
}

/** Files a delivery of a saved connection, if the admin who saved it still is one. */
async function fileFromConnection(
  credentials: AppCredentials,
  { fullName, connection }: Connection,
  { installation, repository }: Ids,
  delivery: Pick<Delivery, 'requestId' | 'receivedAt' | 'issue'>,
): Promise<void> {
  const event = { requestId: delivery.requestId, shortId: delivery.issue.shortId, installation, repository };
  const side = { installationId: installation, repositoryId: repository, fullName };
  const token = await setterAdminToken(credentials, side, connection.setBy);
  if (!token) return log({ ...event, reason: 'sentry-connection-inactive' });
  await fileWith(token, {
    ...delivery,
    target: fullName,
    assignee: connection.setBy.login,
    verification: verificationOf(connection),
  }, event);
}

/**
 * The new or unresolved error of `projectSlug` that a signed body reports, or the answer to a
 * delivery that reports none.
 */
function reported(
  request: Request,
  raw: ArrayBuffer,
  projectSlug: string | undefined,
): Response | { requestId: string; issue: SentryIssue } {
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
  if (!projectSlug || project !== projectSlug) return new Response('ignored');
  const issue = buildPayload(action, data.issue);
  if (!issue) return new Response('invalid issue fields', { status: 400 });
  const requestId = request.headers.get('Request-ID');
  if (!requestId || !REQUEST_ID.test(requestId)) return new Response('invalid Request-ID', { status: 400 });
  return { requestId, issue };
}

const signedBy = (request: Request, secret: string, raw: ArrayBuffer) =>
  signatureValid(secret, request.headers.get('Sentry-Hook-Signature'), raw);

/** The integration set in the Worker's variables, which files in `SENTRY_TARGET`. */
async function fromVariables(request: Request, env: Env, ctx: Context): Promise<Response> {
  const receivedAt = Date.now();
  const { SENTRY_CLIENT_SECRET, SENTRY_PROJECT_SLUG, SENTRY_TARGET, SENTRY_API_TOKEN } = env;
  if (!SENTRY_CLIENT_SECRET) {
    // The request is unauthenticated here, so none of its headers are logged.
    log({ reason: 'sentry-secret-missing', requestId: null });
    return new Response('not configured', { status: 401 });
  }
  const raw = await request.arrayBuffer();
  if (!await signedBy(request, SENTRY_CLIENT_SECRET, raw)) return new Response('invalid signature', { status: 401 });
  const delivery = reported(request, raw, SENTRY_PROJECT_SLUG);
  if (delivery instanceof Response) return delivery;

  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !SENTRY_TARGET || !REPOSITORY.test(SENTRY_TARGET)) {
    log({ reason: 'app-config-missing', requestId: delivery.requestId, shortId: delivery.issue.shortId });
    return new Response('dropped');
  }
  ctx.waitUntil(fileFromVariables({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, {
    ...delivery,
    receivedAt,
    target: SENTRY_TARGET,
    assignee: ASSIGNEE,
    verification: SENTRY_API_TOKEN ? { ...LEGACY_VERIFICATION, token: SENTRY_API_TOKEN } : undefined,
  }));
  return new Response('accepted');
}

const positive = (value: string | null): number | null =>
  value && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : null;

/** The entry of the repository the URL names. Throws when its installation's object fails. */
async function entryOf(objects: ObjectNamespace | undefined, { installation, repository }: Ids) {
  if (!objects) throw new Error('the INSTALLATIONS binding is missing');
  const store = { objects, budget: new Budget(0, 1) };
  const { repositories } = await getRepositories(installation, store, [repository]);
  return repositories[repository];
}

/**
 * The integration of one saved connection, named by the URL's ids. They are no secret: the
 * delivery is trusted only when it is signed with that connection's client secret. An unknown
 * connection and a wrong signature get the same answer, and neither is logged.
 */
async function fromConnection(request: Request, env: Env, ctx: Context, query: URLSearchParams): Promise<Response> {
  const receivedAt = Date.now();
  const refused = () => new Response('not configured', { status: 401 });
  const installation = positive(query.get('installation'));
  const repository = positive(query.get('repository'));
  if (!installation || !repository) return refused();
  const ids = { installation, repository };

  let entry: RepositoryEntry | undefined;
  try {
    entry = await entryOf(env.INSTALLATIONS, ids);
  } catch {
    log({ reason: 'sentry-store-failed', requestId: null, ...ids });
    return new Response('unavailable', { status: 503 });
  }
  // Only the settings routes write the section, after validating it.
  const connection = entry?.sections.sentry as SentryConnection | undefined;
  if (!entry || !connection) return refused();
  const raw = await request.arrayBuffer();
  if (!await signedBy(request, connection.clientSecret, raw)) return refused();
  const delivery = reported(request, raw, connection.projectSlug);
  if (delivery instanceof Response) return delivery;

  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    log({ reason: 'app-config-missing', requestId: delivery.requestId, shortId: delivery.issue.shortId, ...ids });
    return new Response('dropped');
  }
  ctx.waitUntil(fileFromConnection(
    { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY },
    { fullName: entry.fullName, connection },
    ids,
    { ...delivery, receivedAt },
  ));
  return new Response('accepted');
}

/**
 * Receives a Sentry internal integration's webhooks. A URL with `installation` or `repository`
 * names a connection saved on the settings page; one with neither is the integration of the
 * Worker's variables. Nothing in the body is parsed or acted on before its signature verifies, and
 * no GitHub or Sentry call is made before the answer, which Sentry expects within one second.
 */
export async function sentry(request: Request, env: Env, ctx: Context): Promise<Response> {
  const query = new URL(request.url).searchParams;
  return query.has('installation') || query.has('repository')
    ? fromConnection(request, env, ctx, query)
    : fromVariables(request, env, ctx);
}
