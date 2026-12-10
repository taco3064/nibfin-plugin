import { E2E_WORKFLOW_PATH, type E2eRun } from '../filing/e2e-run.ts';
import type { JobInput } from '../filing/job.ts';
import {
  installationToken,
  readNibfinConfig,
  repositoryDispatch,
  type AppCredentials,
  type Failure,
} from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import type { Context, Env } from '../index.ts';
import { log as settingsLog } from '../settings/log.ts';
import { removeData } from '../settings/removal.ts';
import type { Scope } from '../settings/store.ts';

/** The commit status Nibfin writes once a commit has passed its repository's verification line. */
const VERIFY_CONTEXT = 'Nibfin · verify';

/** What asks for a retest: a closed delivered Issue, or a commit that passed verification. */
type Subject =
  | { repository: string; issue: number; sha?: undefined }
  | { repository: string; sha: string; issue?: undefined };
type Trigger = Subject & { delivery: string | null };

/** The fields read from a webhook payload; the different events fill different ones. */
type Payload = {
  action?: unknown;
  issue?: { number?: unknown; labels?: unknown };
  repository?: { full_name?: unknown; default_branch?: unknown; owner?: { login?: unknown } };
  sha?: unknown;
  context?: unknown;
  state?: unknown;
  branches?: unknown;
  installation?: { id?: unknown };
  repositories_removed?: unknown;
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
    | 'retest-left-to-other-trigger'
    | 'filing-event-unusable'
    | 'filing-job-unreachable'
    | Failure['reason'],
  event: { delivery: string | null; repository?: string; issue?: number; sha?: string; run?: number },
  failure?: Failure,
): void {
  console.log(JSON.stringify({
    reason,
    step: failure?.step ?? null,
    status: failure?.status ?? null,
    delivery: event.delivery,
    repository: event.repository ?? null,
    issue: event.issue ?? null,
    sha: event.sha ?? null,
    run: event.run ?? null,
  }));
}

/** Whether `repository` is one of the comma-separated `sources`, without regard to case. */
function isListed(repository: string, sources: string): boolean {
  return sources.split(',').map((source) => source.trim().toLowerCase()).includes(repository.toLowerCase());
}

/** Returns the repository and number when the event closes a delivered Issue in a listed repository. */
function deliveredIssue(payload: Payload | null, sources: string): Subject | null {
  const repository = payload?.repository?.full_name;
  const issue = payload?.issue?.number;
  const labels = payload?.issue?.labels;
  if (payload?.action !== 'closed' || typeof repository !== 'string') return null;
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) return null;
  if (!Array.isArray(labels) || !labels.some((label) => label?.name === 'delivered')) return null;
  return isListed(repository, sources) ? { repository, issue } : null;
}

/**
 * Returns the repository and commit when the event reports that a commit on the default branch of
 * a listed repository passed verification. GitHub names at most 10 branches holding the commit.
 */
function verifiedCommit(payload: Payload | null, sources: string): Subject | null {
  if (payload?.context !== VERIFY_CONTEXT || payload.state !== 'success') return null;
  const { sha, branches } = payload;
  const repository = payload.repository?.full_name;
  const main = payload.repository?.default_branch;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return null;
  if (typeof repository !== 'string' || typeof main !== 'string') return null;
  if (!Array.isArray(branches) || !branches.some((branch) => branch?.name === main)) return null;
  return isListed(repository, sources) ? { repository, sha } : null;
}

/**
 * Asks `target` to retest, if the trigger is the one the source repository's mode uses: a verified
 * commit when its `.nibfin.json` declares a verification line, a delivered Issue otherwise, so that
 * one change never triggers twice. A failure is logged and the event dropped.
 */
async function retest(credentials: AppCredentials, target: string, event: Trigger): Promise<void> {
  const source = await installationToken(credentials, event.repository);
  if (!source.ok) return log(source.reason, event, source);
  const line = await readNibfinConfig(source.data, event.repository);
  if (!line.ok) return log(line.reason, event, line);
  if (line.data !== (event.sha !== undefined)) return log('retest-left-to-other-trigger', event);

  const token = await installationToken(credentials, target);
  if (!token.ok) return log(token.reason, event, token);
  const { repository, issue, sha } = event;
  // JSON leaves out whichever of `issue` and `sha` the trigger does not have.
  const sent = await repositoryDispatch(token.data, target, 'issue-delivered', { repository, issue, sha });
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

/** The data an uninstall or a repository removal covers; null for any other event. */
function removedData(name: string | null, payload: Payload | null): { installation: number; scope: Scope } | null {
  const installation = payload?.installation?.id;
  if (!isPositive(installation)) return null;
  if (name === 'installation' && payload?.action === 'deleted') return { installation, scope: 'all' };
  const removed = payload?.repositories_removed;
  if (name !== 'installation_repositories' || payload?.action !== 'removed' || !Array.isArray(removed)) return null;
  const scope = removed.map((repository) => repository?.id).filter(isPositive);
  return scope.length ? { installation, scope } : null;
}

/**
 * Deletes the removed data before answering, so that a failed delivery shows as failed in the
 * App's settings. GitHub does not send it again on its own.
 */
async function remove(
  { installation, scope }: { installation: number; scope: Scope },
  delivery: string | null,
  env: Env,
): Promise<Response> {
  const details = { delivery, installation, repositories: scope };
  if (!env.INSTALLATIONS) {
    settingsLog('app-config-missing', details);
    return new Response('not configured', { status: 500 });
  }
  const { outcome, kept } = await removeData(env.INSTALLATIONS, installation, scope);
  if (outcome === 'deleted') {
    settingsLog('installation-data-deleted', { ...details, kept });
    return new Response('deleted');
  }
  settingsLog(`installation-data-delete-${outcome}`, { ...details, kept });
  return new Response('not deleted', { status: 500 });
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
  const removal = removedData(name, payload);
  if (removal) return remove(removal, delivery, env);
  const filter = name === 'issues' ? deliveredIssue : name === 'status' ? verifiedCommit : null;
  const subject = filter?.(payload, env.RETEST_SOURCES ?? '');
  if (!subject) return new Response('ignored');

  const event = { delivery, ...subject };
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, RETEST_TARGET } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !RETEST_TARGET || !/^[\w.-]+\/[\w.-]+$/.test(RETEST_TARGET)) {
    log('app-config-missing', event);
    return new Response('dropped');
  }
  ctx.waitUntil(retest({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, RETEST_TARGET, event));
  return new Response('accepted', { status: 202 });
}
