import { E2E_WORKFLOW_PATH, type E2eRun } from '../filing/e2e-run.ts';
import type { JobInput } from '../filing/job.ts';
import {
  installationToken,
  installationTokenFor,
  readNibfinConfig,
  repositoryDispatch,
  type AppCredentials,
  type Failure,
} from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import type { Context, Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { log as settingsLog } from '../settings/log.ts';
import { sideActive } from '../settings/mapping.ts';
import { removeData } from '../settings/removal.ts';
import type { Mapping, Scope } from '../settings/store.ts';

/** The commit status Nibfin writes once a commit has passed its repository's verification line. */
const VERIFY_CONTEXT = 'Nibfin · verify';

/** What asks for a retest: a closed delivered Issue, or a commit that passed verification. */
type Subject =
  | { repository: string; issue: number; sha?: undefined }
  | { repository: string; sha: string; issue?: undefined };
/** The ids the signed payload gives for the repository and its installation. */
type Origin = { installationId: number; repositoryId: number };
type Trigger = Subject & Origin & { delivery: string | null };

/** The fields read from a webhook payload; the different events fill different ones. */
type Payload = {
  action?: unknown;
  issue?: { number?: unknown; labels?: unknown };
  repository?: { id?: unknown; full_name?: unknown; default_branch?: unknown; owner?: { login?: unknown } };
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
    | 'retest-unmapped'
    | 'retest-mapping-inactive'
    | 'retest-settings-unreadable'
    | 'filing-event-unusable'
    | 'filing-job-unreachable'
    | Failure['reason'],
  event: { delivery: string | null; repository?: string; issue?: number; sha?: string; run?: number; target?: string },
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
    // Only a dispatch through a saved mapping names its target.
    ...(event.target === undefined ? {} : { target: event.target }),
  }));
}

/** The installation and repository ids of the event; null when the payload lacks either. */
function origin(payload: Payload | null): Origin | null {
  const installationId = payload?.installation?.id;
  const repositoryId = payload?.repository?.id;
  return isPositive(installationId) && isPositive(repositoryId) ? { installationId, repositoryId } : null;
}

/** Returns the repository and number when the event closes a delivered Issue. */
function deliveredIssue(payload: Payload | null): (Subject & Origin) | null {
  const repository = payload?.repository?.full_name;
  const issue = payload?.issue?.number;
  const labels = payload?.issue?.labels;
  if (payload?.action !== 'closed' || typeof repository !== 'string') return null;
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) return null;
  if (!Array.isArray(labels) || !labels.some((label) => label?.name === 'delivered')) return null;
  const ids = origin(payload);
  return ids && { repository, issue, ...ids };
}

/**
 * Returns the repository and commit when the event reports that a commit on the default branch
 * passed verification. GitHub names at most 10 branches holding the commit.
 */
function verifiedCommit(payload: Payload | null): (Subject & Origin) | null {
  if (payload?.context !== VERIFY_CONTEXT || payload.state !== 'success') return null;
  const { sha, branches } = payload;
  const repository = payload.repository?.full_name;
  const main = payload.repository?.default_branch;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return null;
  if (typeof repository !== 'string' || typeof main !== 'string') return null;
  if (!Array.isArray(branches) || !branches.some((branch) => branch?.name === main)) return null;
  const ids = origin(payload);
  return ids && { repository, sha, ...ids };
}

/**
 * Whether the event is the trigger the source repository's mode uses: a verified commit when its
 * `.nibfin.json` declares a verification line, a delivered Issue otherwise, so that one change
 * never triggers twice. Logs why when it is not, or when the mode cannot be read.
 */
async function isTrigger(token: string, event: Trigger): Promise<boolean> {
  const line = await readNibfinConfig(token, event.repository);
  if (!line.ok) log(line.reason, event, line);
  else if (line.data !== (event.sha !== undefined)) log('retest-left-to-other-trigger', event);
  else return true;
  return false;
}

/** Sends the retest dispatch; `logged` is what the log line names. */
async function dispatch(
  token: string,
  target: string,
  event: Trigger,
  logged: Trigger & { target?: string } = event,
): Promise<void> {
  const { repository, issue, sha } = event;
  // JSON leaves out whichever of `issue` and `sha` the trigger does not have.
  const sent = await repositoryDispatch(token, target, 'issue-delivered', { repository, issue, sha });
  if (!sent.ok) return log(sent.reason, logged, sent);
  log('retest-dispatched', logged);
}

/**
 * Asks the target named by the Worker variables to retest, with tokens of the installations found
 * by repository name. A failure is logged and the event dropped.
 */
async function retestListed(credentials: AppCredentials, target: string, event: Trigger): Promise<void> {
  const source = await installationToken(credentials, event.repository);
  if (!source.ok) return log(source.reason, event, source);
  if (!await isTrigger(source.data, event)) return;

  const token = await installationToken(credentials, target);
  if (!token.ok) return log(token.reason, event, token);
  await dispatch(token.data, target, event);
}

/**
 * Asks the target of a saved mapping to retest, once its setter proves to be still admin of both
 * repositories (Proposal R13.11). Each token reaches one repository, named by id. A failure is
 * logged and the event dropped.
 */
async function retestMapped(credentials: AppCredentials, mapping: Mapping, event: Trigger): Promise<void> {
  const source = await installationTokenFor(credentials, event.installationId, [event.repositoryId]);
  if (!source.ok) return log(source.reason, event, source);
  if (!await isTrigger(source.data, event)) return;

  const from = await sideActive(credentials, mapping, 'source', source.data);
  const to = from.ok ? await sideActive(credentials, mapping, 'target') : from;
  if (!to.ok) {
    return to.reason === 'inactive' ? log('retest-mapping-inactive', event) : log(to.reason, event, to);
  }
  const target = mapping.target.fullName;
  await dispatch(to.token, target, event, { ...event, target });
}

/**
 * Sends the event where its repository's settings say: to the target of the mapping saved in the
 * event's own installation, else to `RETEST_TARGET` for a repository listed in `RETEST_SOURCES`.
 * Settings that cannot be read send nothing, since a saved mapping may exist.
 */
async function notify(env: Env, credentials: AppCredentials, event: Trigger): Promise<void> {
  let settings: RepositorySettings;
  try {
    const repository = { id: event.repositoryId, fullName: event.repository };
    // One object call and no GitHub call.
    const read = await repositorySettings(env, event.installationId, [repository], new Budget(0, 1));
    settings = read[0] as RepositorySettings;
  } catch {
    return log('retest-settings-unreadable', event);
  }
  const mapping = settings.mappings.find((saved) => saved.function === 'retest');
  if (mapping) return retestMapped(credentials, mapping, event);
  if (settings.sections.retest?.source !== 'variables') return log('retest-unmapped', event);

  const target = env.RETEST_TARGET;
  if (!target || !/^[\w.-]+\/[\w.-]+$/.test(target)) return log('app-config-missing', event);
  await retestListed(credentials, target, event);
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
  const { outcome, kept } = await removeData(env.INSTALLATIONS, env.NOTION_WORKSPACES, installation, scope);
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
  const subject = filter?.(payload);
  if (!subject) return new Response('ignored');

  const event = { delivery, ...subject };
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, INSTALLATIONS } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !INSTALLATIONS) {
    log('app-config-missing', event);
    return new Response('dropped');
  }
  ctx.waitUntil(notify(env, { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, event));
  return new Response('accepted', { status: 202 });
}
