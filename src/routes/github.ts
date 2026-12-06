import { E2E_WORKFLOW_PATH, type E2eRun } from '../filing/e2e-run.ts';
import type { JobInput } from '../filing/job.ts';
import {
  installationToken,
  repositoryDispatch,
  type AppCredentials,
  type Failure,
} from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import type { Context, Env } from '../index.ts';

type Delivered = {
  delivery: string | null;
  repository: string;
  issue: number;
};

/** The fields read from a webhook payload; `issues` and `workflow_run` events fill different ones. */
type Payload = {
  action?: unknown;
  issue?: { number?: unknown; labels?: unknown };
  repository?: { full_name?: unknown; owner?: { login?: unknown } };
  workflow_run?: {
    id?: unknown;
    run_attempt?: unknown;
    path?: unknown;
    run_started_at?: unknown;
    created_at?: unknown;
    display_title?: unknown;
    html_url?: unknown;
  };
};

/**
 * Writes one JSON log line. Callers pass only fixed strings, statuses and event
 * identifiers: never secrets, tokens, signatures, bodies or error messages.
 */
function log(
  reason:
    | 'webhook-secret-missing'
    | 'app-config-missing'
    | 'retest-dispatched'
    | 'filing-event-unusable'
    | 'filing-job-unreachable'
    | Failure['reason'],
  event: { delivery: string | null; repository?: string; issue?: number; run?: number },
  failure?: Failure,
): void {
  console.log(JSON.stringify({
    reason,
    step: failure?.step ?? null,
    status: failure?.status ?? null,
    delivery: event.delivery,
    repository: event.repository ?? null,
    issue: event.issue ?? null,
    run: event.run ?? null,
  }));
}

/** Returns the repository and number when the event closes a delivered Issue in a listed repository. */
function deliveredIssue(payload: Payload | null, sources: string): Omit<Delivered, 'delivery'> | null {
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

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isDate = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/**
 * The run to file when the event reports that a run of the e2e workflow in `repository`
 * completed, whatever its conclusion; null for any other event. `unusable` is such a run without
 * a start time or an owner login, which filing cannot do without.
 */
function completedRun(
  payload: Payload | null,
  repository: string,
): { run: E2eRun; assignee: string } | 'unusable' | null {
  const name = payload?.repository?.full_name;
  const run = payload?.workflow_run;
  if (payload?.action !== 'completed' || typeof name !== 'string') return null;
  if (name.toLowerCase() !== repository.toLowerCase() || run?.path !== E2E_WORKFLOW_PATH) return null;
  const { id, run_attempt: attempt } = run;
  if (!isPositive(id) || !isPositive(attempt)) return null;
  // A re-run attempt starts later than the run was created.
  const since = isDate(run.run_started_at) ? run.run_started_at : run.created_at;
  const assignee = payload.repository?.owner?.login;
  if (!isDate(since) || typeof assignee !== 'string' || !assignee) return 'unusable';
  const url = typeof run.html_url === 'string' ? run.html_url : `https://github.com/${repository}/actions/runs/${id}`;
  const title = typeof run.display_title === 'string' ? run.display_title : undefined;
  return { assignee, run: { id, attempt, since, url, title } };
}

/**
 * Hands the run to its filing job, one per repository, run and attempt, and makes no GitHub call.
 * A handoff that fails is logged; the run's `workflow_run` event, redelivered, hands it over again.
 */
async function handOff(jobs: NonNullable<Env['FILING_JOB']>, input: JobInput): Promise<void> {
  const { repository, run } = input;
  const event = { delivery: input.delivery, repository, run: run.id };
  try {
    const stub = jobs.get(jobs.idFromName(`${repository.toLowerCase()}#${run.id}#${run.attempt}`));
    const answer = await stub.fetch(new Request('https://filing-job/', { method: 'POST', body: JSON.stringify(input) }));
    if (!answer.ok) log('filing-job-unreachable', event);
  } catch {
    log('filing-job-unreachable', event);
  }
}

/** Answers a `workflow_run` event; a completed e2e run's requests are filed by its durable job. */
function workflowRun(payload: Payload | null, delivery: string | null, env: Env, ctx: Context): Response {
  const { PLUS_FILING: mode, FILING_REPOSITORY: repository = '', FILING_JOB: jobs } = env;
  if (mode !== 'log' && mode !== 'write') return new Response('ignored');
  const completed = completedRun(payload, repository);
  if (!completed) return new Response('ignored');
  if (completed === 'unusable') {
    log('filing-event-unusable', { delivery, repository });
    return new Response('dropped');
  }
  const { run, assignee } = completed;
  const event = { delivery, repository, run: run.id };
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY || !jobs) {
    log('app-config-missing', event);
    return new Response('dropped');
  }
  ctx.waitUntil(handOff(jobs, { repository, delivery, run, assignee, mode }));
  return new Response('accepted', { status: 202 });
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

  let payload: Payload | null;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response('invalid JSON', { status: 400 });
  }

  const name = request.headers.get('X-GitHub-Event');
  if (name === 'workflow_run') return workflowRun(payload, delivery, env, ctx);
  const issue = name === 'issues'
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
