import { codeqlDelivery } from '../alerts/codeql.ts';
import { pokeAlertScans } from '../alerts/scan.ts';
import { dependabotDelivery } from '../alerts/dependabot.ts';
import { type E2eRun, type ListVersion } from '../filing/e2e-run.ts';
import type { JobInput } from '../filing/job.ts';
import {
  installationTokenFor,
  readNibfinConfig,
  repositoryDispatch,
  type AppCredentials,
  type Failure,
} from '../github/app.ts';
import { verifySignature } from '../github/webhook.ts';
import { checkReleases } from '../releases/check.ts';
import type { Context, Env } from '../index.ts';
import type { WorkerSyncInput } from '../notion/workspace.ts';
import { workerEvent } from '../proposal/payload.ts';
import { Budget } from '../settings/budget.ts';
import { userOf } from '../settings/defaults.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { log as settingsLog } from '../settings/log.ts';
import { sideActive } from '../settings/mapping.ts';
import { removeData } from '../settings/removal.ts';
import { wakeUpdates } from '../updates/trigger.ts';
import { alertEvent } from './alert-events.ts';
import { installed, recordInstalled } from './installation-events.ts';
import { accepted, recordAccepted } from './permission-events.ts';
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
  repository?: { id?: unknown; full_name?: unknown; default_branch?: unknown; owner?: unknown };
  sha?: unknown;
  context?: unknown;
  state?: unknown;
  branches?: unknown;
  installation?: { id?: unknown };
  repositories_removed?: unknown;
  sender?: { login?: unknown };
  client_payload?: unknown;
  workflow_run?: {
    id?: unknown;
    run_attempt?: unknown;
    path?: unknown;
    conclusion?: unknown;
    head_branch?: unknown;
    run_started_at?: unknown;
    created_at?: unknown;
    display_title?: unknown;
    html_url?: unknown;
    head_repository?: { id?: unknown } | null;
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
    | 'filing-settings-unreadable'
    | 'filing-job-unreachable'
    | 'proposal-sender-refused'
    | 'proposal-event-unusable'
    | 'proposal-settings-unreadable'
    | 'proposal-sync-off'
    | 'proposal-job-unreachable'
    | Failure['reason'],
  event: { delivery: string | null; repository?: string; issue?: number; sha?: string; run?: number; target?: string; sender?: string | null },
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
    // Only a refused Proposal dispatch names its sender.
    ...(event.sender === undefined ? {} : { sender: event.sender }),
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
 * `.nibfin/settings.json` declares a verification line, a delivered Issue otherwise, so that one change
 * never triggers twice. Logs why when it is not, or when the mode cannot be read.
 */
async function isTrigger(token: string, event: Trigger): Promise<boolean> {
  const line = await readNibfinConfig(token, event.repository);
  if (!line.ok) log(line.reason, event, line);
  else if (line.data.verificationLine !== (event.sha !== undefined)) log('retest-left-to-other-trigger', event);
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
 * Sends the event to the target of the retest mapping saved in the event's own installation; without
 * one, nowhere. Settings that cannot be read send nothing.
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
  if (!mapping) return log('retest-unmapped', event);
  await retestMapped(credentials, mapping, event);
}

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isDate = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** A completed run, and what the settings of its repository are looked up by. */
type Completed = Origin & {
  repository: string;
  delivery: string | null;
  run: E2eRun;
  /** The path of the workflow file the run is of. */
  path: unknown;
  /** The repository the run's commit comes from, which differs for a fork's run. */
  head: unknown;
  conclusion: unknown;
  /** The branch the run is of, and the repository's default branch. */
  branch: unknown;
  defaultBranch: unknown;
};

/**
 * The completed run the event reports, whatever its conclusion; null for any other event, and for a
 * run without a start time, which filing cannot do without.
 */
function completedRun(payload: Payload | null, delivery: string | null): Completed | null {
  const repository = payload?.repository?.full_name;
  const run = payload?.workflow_run;
  if (payload?.action !== 'completed' || typeof repository !== 'string' || !run) return null;
  const { id, run_attempt: attempt } = run;
  const ids = origin(payload);
  if (!ids || !isPositive(id) || !isPositive(attempt)) return null;
  // A re-run attempt starts later than the run was created.
  const since = isDate(run.run_started_at) ? run.run_started_at : run.created_at;
  if (!isDate(since)) return null;
  const url = typeof run.html_url === 'string' ? run.html_url : `https://github.com/${repository}/actions/runs/${id}`;
  const title = typeof run.display_title === 'string' ? run.display_title : undefined;
  return {
    ...ids,
    repository,
    delivery,
    run: { id, attempt, since, url, title },
    path: run.path,
    head: run.head_repository?.id,
    conclusion: run.conclusion,
    branch: run.head_branch,
    defaultBranch: payload.repository?.default_branch,
  };
}

/**
 * Wakes the Dependency updates job when the run is a success on the default branch of the repository
 * itself (a fork's branch of the same name never counts) of a workflow file.
 */
function wakeAfterRun(env: Env, completed: Completed): Promise<void> {
  const { installationId, repositoryId, repository, path, head, conclusion, branch, defaultBranch } = completed;
  const unusable = typeof path !== 'string' || !path.startsWith('.github/workflows/') || path.length > 255;
  if (unusable || conclusion !== 'success' || head !== repositoryId) return Promise.resolve();
  if (typeof branch !== 'string' || branch === '' || branch !== defaultBranch) return Promise.resolve();
  return wakeUpdates(env, { installationId, repositoryId, fullName: repository, trigger: `run:${path}` });
}

/**
 * Hands the run to its filing job and makes no GitHub call. A handoff that fails is logged; the
 * run's `workflow_run` event, redelivered, hands it over again.
 */
async function handOff(jobs: NonNullable<Env['FILING_JOB']>, name: string, input: JobInput): Promise<void> {
  const { repository, run } = input;
  const event = { delivery: input.delivery, repository, run: run.id };
  try {
    const stub = jobs.get(jobs.idFromName(`${name}#${run.id}#${run.attempt}`));
    const answer = await stub.fetch(new Request('https://filing-job/', { method: 'POST', body: JSON.stringify(input) }));
    if (!answer.ok) log('filing-job-unreachable', event);
  } catch {
    log('filing-job-unreachable', event);
  }
}

/** A stored filing section, as the settings page saves it. */
type FilingSetting = { workflow: string; mode: string; format: ListVersion; setBy: { id: number; login: string } };

/**
 * Hands the run over when the filing setting saved for its repository, in the event's own
 * installation, names its workflow. Settings that cannot be read file nothing. Any other run is left
 * without a log line.
 */
async function fileRun(env: Env, jobs: NonNullable<Env['FILING_JOB']>, completed: Completed): Promise<void> {
  const { installationId, repositoryId, repository, delivery, run, path, head } = completed;
  const event = { delivery, repository, run: run.id };
  let settings: RepositorySettings;
  try {
    const named = { id: repositoryId, fullName: repository };
    // One object call and no GitHub call.
    const read = await repositorySettings(env, installationId, [named], new Budget(0, 1));
    settings = read[0] as RepositorySettings;
  } catch {
    return log('filing-settings-unreadable', event);
  }
  const setting = settings.sections.filing as FilingSetting | undefined;
  if (!setting) return;
  const { workflow, mode, format, setBy } = setting;
  if (path !== workflow || (mode !== 'log' && mode !== 'write')) return;
  // A fork's run, which anyone may start by a pull request, decides no writes.
  if (!isPositive(head)) return log('filing-event-unusable', event);
  if (head !== repositoryId) return;
  const ids = { installationId, repositoryId };
  const input: JobInput = { repository, delivery, run, mode, ...ids, workflow, format, setter: setBy, assignee: setBy.login };
  await handOff(jobs, `inst:${installationId}:${repositoryId}`, input);
}

/** Answers a `workflow_run` event; the requests of a completed filing run are filed by its durable job. */
function workflowRun(payload: Payload | null, delivery: string | null, env: Env, ctx: Context): Response {
  const completed = completedRun(payload, delivery);
  if (!completed) return new Response('ignored');
  // A deployment without the job binding has no extra background work.
  if (env.UPDATES_JOB) ctx.waitUntil(wakeAfterRun(env, completed));
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, INSTALLATIONS, FILING_JOB: jobs } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !INSTALLATIONS || !jobs) {
    const { repository, run } = completed;
    log('app-config-missing', { delivery, repository, run: run.id });
    return new Response('dropped');
  }
  ctx.waitUntil(fileRun(env, jobs, completed));
  return new Response('accepted', { status: 202 });
}

type ProposalDispatch = { delivery: string | null; repository: string };

/**
 * Hands a Worker Proposal version to its filing job when the repository has the sync on, and makes
 * no GitHub call. A failure is logged and the event dropped; redelivering it hands it over again.
 */
async function fileProposal(
  env: Env,
  jobs: NonNullable<Env['SPEC_SYNC_JOB']>,
  input: WorkerSyncInput,
  dispatched: ProposalDispatch,
): Promise<void> {
  const { installationId, repositoryId, event } = input;
  let settings: RepositorySettings;
  try {
    const named = { id: repositoryId, fullName: dispatched.repository };
    // One object call and no GitHub call.
    const read = await repositorySettings(env, installationId, [named], new Budget(0, 1), input.account);
    settings = read[0] as RepositorySettings;
  } catch {
    return log('proposal-settings-unreadable', dispatched);
  }
  if (settings.functions.proposal.state !== 'on') return log('proposal-sync-off', dispatched);
  try {
    const name = `worker#${installationId}#${repositoryId}#${event.project.id}#${event.version}`;
    const stub = jobs.get(jobs.idFromName(name));
    const answer = await stub.fetch(new Request('https://spec-sync-job/', { method: 'POST', body: JSON.stringify(input) }));
    if (!answer.ok) log('proposal-job-unreachable', dispatched);
  } catch {
    log('proposal-job-unreachable', dispatched);
  }
}

/**
 * Answers a `repository_dispatch`. Only the Proposal event of a listed Nibfin App bot is acted on:
 * anyone who can write to a repository can send a dispatch to it.
 */
function proposalUpdated(payload: Payload | null, delivery: string | null, env: Env, ctx: Context): Response {
  if (payload?.action !== 'nibfin-proposal-updated') return new Response('ignored');
  const named = payload.repository?.full_name;
  const dispatched = { delivery, repository: typeof named === 'string' ? named : '' };
  const { PROPOSAL_SENDERS: senders, SPEC_SYNC_JOB: jobs, INSTALLATIONS } = env;
  if (!senders || !jobs || !INSTALLATIONS) {
    log('app-config-missing', dispatched);
    return new Response('dropped');
  }
  const login = typeof payload.sender?.login === 'string' ? payload.sender.login : null;
  const listed = senders.split(',').map((sender) => sender.trim().toLowerCase());
  if (login === null || !listed.includes(login.toLowerCase())) {
    log('proposal-sender-refused', { ...dispatched, sender: login });
    return new Response('ignored');
  }
  const ids = origin(payload);
  const event = workerEvent(payload.client_payload, new Date().toISOString());
  if (!ids || !event) {
    log('proposal-event-unusable', dispatched);
    return new Response('dropped');
  }
  const input: WorkerSyncInput = {
    source: 'worker',
    ...ids,
    event,
    ...(dispatched.repository ? { fullName: dispatched.repository } : {}),
    account: userOf(payload.repository?.owner),
  };
  ctx.waitUntil(fileProposal(env, jobs, input, dispatched));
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
  const { outcome, kept } = await removeData(env.INSTALLATIONS, env.NOTION_WORKSPACES, installation, scope, env.SENTRY_INSTALLATIONS, env.LANGUAGE_JOB, env.UPGRADE_JOB);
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
 * so that the webhook is answered within GitHub's time limit. Once the answer is
 * decided, a verified delivery also pokes the shared release data, which reads
 * the official sources when an hour has passed.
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
  let payload: Payload | null = null;
  let valid = true;
  try {
    payload = JSON.parse(body);
  } catch {
    valid = false;
  }
  const response = valid
    ? await answer(payload, request.headers.get('X-GitHub-Event'), delivery, env, ctx)
    : new Response('invalid JSON', { status: 400 });
  checkReleases(env, ctx);
  pokeAlertScans(env, ctx, payload);
  return response;
}

/** Decides the answer to a delivery whose signature verified, and hands its work to the background. */
async function answer(payload: Payload | null, name: string | null, delivery: string | null, env: Env, ctx: Context): Promise<Response> {
  if (name === 'workflow_run') return workflowRun(payload, delivery, env, ctx);
  const removal = removedData(name, payload);
  if (removal) return remove(removal, delivery, env);
  const record = installed(name, payload);
  if (record) return recordInstalled(record, delivery, env);
  const permissions = accepted(name, payload);
  if (permissions) return recordAccepted(permissions, delivery, env);
  if (name === 'repository_dispatch') return proposalUpdated(payload, delivery, env, ctx);
  if (name === 'code_scanning_alert') {
    return alertEvent({ function: 'codeql', alert: codeqlDelivery(payload) }, payload, delivery, env, ctx);
  }
  if (name === 'dependabot_alert') {
    return alertEvent({ function: 'dependabot', alert: dependabotDelivery(payload) }, payload, delivery, env, ctx);
  }
  const filter = name === 'issues' ? deliveredIssue : name === 'status' ? verifiedCommit : null;
  const subject = filter?.(payload);
  if (!subject) return new Response('ignored');
  if (name === 'status' && env.UPDATES_JOB) {
    const { installationId, repositoryId, repository: fullName } = subject;
    ctx.waitUntil(wakeUpdates(env, { installationId, repositoryId, fullName, trigger: 'verify' }));
  }

  const event = { delivery, ...subject };
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, INSTALLATIONS } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !INSTALLATIONS) {
    log('app-config-missing', event);
    return new Response('dropped');
  }
  ctx.waitUntil(notify(env, { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, event));
  return new Response('accepted', { status: 202 });
}
