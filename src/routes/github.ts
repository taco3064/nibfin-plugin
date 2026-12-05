import {
  E2E_WORKFLOW_PATH,
  fileE2eRun,
  MAX_ARTIFACT_BYTES,
  type Artifact,
  type E2eRun,
  type FilingMode,
  type Job,
} from '../filing/e2e-run.ts';
import { CallFailed, filingClient } from '../filing/index.ts';
import {
  downloadArtifact,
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

/** The identifiers of a completed run's event, as every log line about it carries them. */
type Completed = {
  delivery: string | null;
  repository: string;
  run: number;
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
    | 'filing-started'
    | 'filing-superseded'
    | 'filing-finished'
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

type RunFiling = {
  credentials: AppCredentials;
  mode: FilingMode;
  assignee: string;
  run: E2eRun;
  event: Completed;
};

/** Reads the run's artifacts and jobs and files its requests. A failed read drops the event. */
async function fileRun({ credentials, mode, assignee, run, event }: RunFiling): Promise<void> {
  const { repository } = event;
  // Issues in the owner's other repositories may cover requests, so the token is not limited to
  // this repository; its permissions are limited to what downloading and filing need.
  const token = await installationToken(credentials, repository, { permissions: { issues: 'write', actions: 'read' } });
  if (!token.ok) return log(token.reason, event, token);
  const client = filingClient(token.data);
  const path = `/repos/${repository}/actions/runs/${run.id}`;
  let artifacts: Artifact[];
  let jobs: Job[];
  try {
    artifacts = await client.list<Artifact>(`${path}/artifacts`, 'artifacts');
    jobs = await client.list<Job>(`${path}/jobs?filter=latest`, 'jobs');
  } catch (error) {
    // Anything but a given-up call is an answer that arrived without the expected list.
    const failure: Failure = error instanceof CallFailed
      ? error.failure
      : { ok: false, reason: 'github-api-failed', step: 'filing', status: null };
    return log(failure.reason, event, failure);
  }
  // Every job listed as latest reports the run's newest attempt, even one that attempt did not
  // run again. So a higher number means a newer attempt, which files the run when it completes.
  if (jobs.some((job) => (job.run_attempt ?? 0) > run.attempt)) return log('filing-superseded', event);
  await fileE2eRun({
    client,
    repository,
    assignee,
    run,
    artifacts,
    jobs,
    mode,
    download: async (id) => {
      const archive = await downloadArtifact(token.data, repository, id, MAX_ARTIFACT_BYTES);
      if (!archive.ok) log(archive.reason, event, archive);
      return archive;
    },
    log: (line) => console.log(JSON.stringify({ ...line, ...event })),
  });
}

/** Files a completed run's requests between two log lines, so that a run cut off shows as unfinished. */
async function filing(work: RunFiling): Promise<void> {
  log('filing-started', work.event);
  await fileRun(work);
  log('filing-finished', work.event);
}

/** Answers a `workflow_run` event; the requests of a completed e2e run are filed in the background. */
function workflowRun(payload: Payload | null, delivery: string | null, env: Env, ctx: Context): Response {
  const { PLUS_FILING: mode, FILING_REPOSITORY: repository = '' } = env;
  if (mode !== 'log' && mode !== 'write') return new Response('ignored');
  const completed = completedRun(payload, repository);
  if (!completed) return new Response('ignored');
  if (completed === 'unusable') {
    log('filing-event-unusable', { delivery, repository });
    return new Response('dropped');
  }
  const { run, assignee } = completed;
  const event = { delivery, repository, run: run.id };
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    log('app-config-missing', event);
    return new Response('dropped');
  }
  const credentials = { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };
  ctx.waitUntil(filing({ credentials, mode, assignee, run, event }));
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
