import { installationToken, repositoryDispatch, type AppCredentials, type Failure } from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import type { Context, Env } from '../index.ts';

type Delivered = {
  delivery: string | null;
  repository: string;
  issue: number;
};

type IssuesEvent = {
  action?: unknown;
  issue?: { number?: unknown; labels?: unknown };
  repository?: { full_name?: unknown };
};

/**
 * Writes one JSON log line. Callers pass only fixed strings, statuses and event
 * identifiers: never secrets, tokens, signatures, bodies or error messages.
 */
function log(
  reason: 'webhook-secret-missing' | 'app-config-missing' | 'retest-dispatched' | Failure['reason'],
  event: { delivery: string | null; repository?: string; issue?: number },
  failure?: Failure,
): void {
  console.log(JSON.stringify({
    reason,
    step: failure?.step ?? null,
    status: failure?.status ?? null,
    delivery: event.delivery,
    repository: event.repository ?? null,
    issue: event.issue ?? null,
  }));
}

/** Returns the repository and number when the event closes a delivered Issue in a listed repository. */
function deliveredIssue(payload: IssuesEvent | null, sources: string): Omit<Delivered, 'delivery'> | null {
  const repository = payload?.repository?.full_name;
  const issue = payload?.issue?.number;
  const labels = payload?.issue?.labels;
  if (payload?.action !== 'closed' || typeof repository !== 'string') return null;
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) return null;
  if (!Array.isArray(labels) || !labels.some((label) => label?.name === 'delivered')) return null;
  const listed = sources.split(',').map((source) => source.trim().toLowerCase());
  return listed.includes(repository.toLowerCase()) ? { repository, issue } : null;
}

/** Asks `target` to retest what the Issue delivered. A failure is logged and the event dropped. */
async function retest(credentials: AppCredentials, target: string, event: Delivered): Promise<void> {
  const token = await installationToken(credentials, target);
  if (!token.ok) return log(token.reason, event, token);
  const sent = await repositoryDispatch(token.data, target, 'issue-delivered', {
    repository: event.repository,
    issue: event.issue,
  });
  if (!sent.ok) return log(sent.reason, event, sent);
  log('retest-dispatched', event);
}

/**
 * Receives GitHub App webhooks. Nothing in the body is parsed or acted on before
 * its signature verifies, and GitHub is only called after the answer is decided,
 * so that the webhook is answered within GitHub's time limit.
 */
export async function github(request: Request, env: Env, ctx: Context): Promise<Response> {
  const delivery = request.headers.get('X-GitHub-Delivery');
  if (!env.GITHUB_WEBHOOK_SECRET) {
    log('webhook-secret-missing', { delivery });
    return new Response('not configured', { status: 500 });
  }
  const body = await request.text();
  const signature = request.headers.get('X-Hub-Signature-256');
  if (!await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, signature)) {
    return new Response('invalid signature', { status: 401 });
  }

  let payload: IssuesEvent | null;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response('invalid JSON', { status: 400 });
  }

  const issue = request.headers.get('X-GitHub-Event') === 'issues'
    ? deliveredIssue(payload, env.RETEST_SOURCES ?? '')
    : null;
  if (!issue) return new Response('ignored');

  const event = { delivery, ...issue };
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, RETEST_TARGET } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !RETEST_TARGET || !/^[\w.-]+\/[\w.-]+$/.test(RETEST_TARGET)) {
    log('app-config-missing', event);
    return new Response('dropped');
  }
  ctx.waitUntil(retest({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, RETEST_TARGET, event));
  return new Response('accepted', { status: 202 });
}
