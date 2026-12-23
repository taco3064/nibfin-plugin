/*
 * The durable job that files a repository's new alerts, one object for each alert function,
 * installation and repository. It is the only code that writes the function's request there, so
 * that alerts arriving together never open two. It advances one persisted step per alarm:
 * `prepare` takes a batch of the waiting alerts, checks the function's owner and finds the
 * Assignee, and `file` writes the batch through a journaled client, in as many steps as its GitHub
 * calls need. A step that fails runs again, at most `MAX_TRIES` times. The alarm only runs the
 * next step of work already received, and the job keeps nothing once no alert waits.
 */
import { CallFailed } from '../filing/client.ts';
import { remember } from '../filing/context.ts';
import { fileSubject } from '../filing/file.ts';
import { startFiling } from '../filing/index.ts';
import { blobWrites, commit, MAX_STEP_CALLS, MAX_TRIES, readBlob, type JobStorage } from '../filing/job.ts';
import { journaledClient, type JournalEntry } from '../filing/journal.ts';
import {
  labelNames,
  MAX_BODY,
  readIssue,
  REQUEST_LABEL,
  type Filed,
  type FilingContext,
  type RequestIssue,
  type Subject,
} from '../filing/types.ts';
import { installationTokenFor, type AppCredentials } from '../github/app.ts';
import { Budget } from '../settings/budget.ts';
import type { Owner } from '../settings/defaults.ts';
import { ownerStillAdmin } from '../settings/mapping.ts';
import {
  releaseAlertScan,
  setPause,
  settleAlerts,
  waitingAlerts,
  type AlertFunction,
  type ObjectNamespace,
  type SettledAlert,
  type Store,
  type WaitingAlert,
} from '../settings/store.ts';
import { alertAssignee } from './assignee.ts';
import { readStep, type ReadHost, type ReadJob, type ReadState } from './read.ts';
import { requestText } from './text.ts';

export type AlertJobStorage = JobStorage & { deleteAll(): Promise<void> };

export type AlertJobEnv = {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  INSTALLATIONS?: ObjectNamespace;
};

/**
 * What a job files: one function's alerts of one repository. The name and the personal account come
 * from the event; a job stored before they were added has neither.
 */
export type AlertJobInput = {
  function: AlertFunction;
  installationId: number;
  repositoryId: number;
  fullName?: string;
  account?: Owner | null;
};

/**
 * The permissions of each function's tokens, which are limited to its repository. Only a CodeQL
 * alert names a commit, whose pull requests are read to find the Assignee.
 */
const PERMISSIONS: Record<AlertFunction, Record<string, 'read' | 'write'>> = {
  codeql: { issues: 'write', pull_requests: 'read' },
  dependabot: { issues: 'write' },
};
/** The most alerts, and distinct commits, of one batch, which bound the calls of `prepare`. */
const MAX_ALERTS = 20;
const MAX_COMMITS = 4;
/** Room left under the body limit for the run marker. */
const MARKER_ROOM = 200;
/** How long before the batch started the reads of its own writes reach, for clock differences. */
const SINCE_MARGIN_MS = 60_000;

/** The alerts filed together, under one run marker. */
type Batch = { id: string; startedAt: string; alerts: WaitingAlert[] };

/** What `prepare` fixed for writing, so that every `file` step makes the same calls. */
type Filing = {
  batch: Batch;
  fullName: string;
  setter: { id: number; login: string };
  /** The Assignee of a new request, when the alerts' commits name one. */
  assignee: string | null;
  /** The number of the request last written. */
  request: number | null;
};

type JobRecord = {
  input: AlertJobInput;
  /** Invocations of the current step that have started. */
  tries: number;
  /** Times the filing started over because its journal did not fit the rules. */
  restarts: number;
} & ({ step: 'prepare'; batch?: Batch } | ({ step: 'file' } & Filing) | (ReadState & { input: ReadJob['input'] }));

const JOB = 'job';
const JOURNAL = 'journal';
/** How many times the job was woken, kept apart so that a running step cannot overwrite it. */
const WAKES = 'wakes';

const settled = ({ alerts }: { alerts: WaitingAlert[] }): SettledAlert[] =>
  alerts.map(({ alert, version, storedAt }) => ({ number: alert.number, version, storedAt }));

/** Whether the text of these alerts stays under the body limit. */
const fits = (name: AlertFunction, alerts: WaitingAlert[]): boolean => {
  const { comment, body } = requestText(name, alerts.map((entry) => entry.alert));
  return Math.max(body.length, comment.length) <= MAX_BODY - MARKER_ROOM;
};

/**
 * The oldest waiting alerts that one write holds, all of the kind of the oldest: the alerts of a
 * webhook, or those the read of the open alerts found, which are never mixed in one batch.
 */
function batchOf(name: AlertFunction, waiting: WaitingAlert[]): Batch {
  const read = waiting[0]?.origin === 'read';
  const kind = waiting.filter(({ origin }) => (origin === 'read') === read);
  const alerts: WaitingAlert[] = [];
  if (read) {
    // No Assignee is searched for them, so only the size of the text limits the batch. The text only
    // grows with each alert, so the most that fits is found by halving.
    let low = 1;
    let high = kind.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(name, kind.slice(0, middle))) low = middle;
      else high = middle - 1;
    }
    alerts.push(...kind.slice(0, low));
  } else {
    const commits = new Set<string>();
    for (const next of kind.slice(0, MAX_ALERTS)) {
      const { commit: sha } = next.alert;
      if (sha) commits.add(sha);
      if (commits.size > MAX_COMMITS || (alerts.length && !fits(name, [...alerts, next]))) break;
      alerts.push(next);
    }
  }
  return { id: crypto.randomUUID(), startedAt: new Date().toISOString(), alerts };
}

/** Whether every alert of the batch still waits as it was taken. */
function stillWaiting(batch: Batch, waiting: WaitingAlert[]): boolean {
  const now = new Set(settled({ alerts: waiting }).map((entry) => JSON.stringify(entry)));
  return settled(batch).every((entry) => now.has(JSON.stringify(entry)));
}

/**
 * Puts the request last written into the context when it is still the open one, since GitHub's
 * list may not show it yet, or still show a request closed before it. A request that is deleted
 * (410), missing (404) or transferred leaves what the list gave.
 */
export async function useLastRequest(ctx: FilingContext, title: string, number: number): Promise<void> {
  if (ctx.open.get(title)?.number === number) return;
  let issue: RequestIssue;
  try {
    issue = await readIssue(ctx, number);
  } catch (error) {
    if (error instanceof CallFailed && (error.failure.status === 404 || error.failure.status === 410)) return;
    throw error;
  }
  if (issue.number !== number || issue.state !== 'open' || issue.title !== title) return;
  if (!labelNames(issue).includes(REQUEST_LABEL)) return;
  ctx.open.set(title, issue);
  remember(ctx.known, title, number);
}

export class AlertJob {
  private readonly storage: AlertJobStorage;
  private readonly env: AlertJobEnv;
  /** Whether a step is running now. */
  private busy = false;
  /** The wake count when the running step started. */
  private seen = 0;

  constructor(state: { storage: AlertJobStorage }, env: AlertJobEnv) {
    this.storage = state.storage;
    this.env = env;
  }

  /** A wake: an alert of this repository waits. */
  async fetch(request: Request): Promise<Response> {
    const input = await request.json() as AlertJobInput;
    const wakes = (await this.storage.get<number>(WAKES) ?? 0) + 1;
    const job = await this.storage.get<JobRecord>(JOB);
    const fresh: JobRecord = { input, step: 'prepare', tries: 0, restarts: 0 };
    await commit(this.storage, { [WAKES]: wakes, ...(job ? {} : { [JOB]: fresh }) });
    if (!this.busy && (await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return new Response('accepted', { status: 202 });
  }

  /** Runs the next step. A failure is thrown again, so that the platform retries the alarm. */
  async alarm(): Promise<void> {
    const job = await this.storage.get<JobRecord>(JOB);
    if (!job) return;
    // Every job was made by a wake, which counted itself.
    this.seen = await this.storage.get<number>(WAKES) as number;
    // The invocations that started this step all ended without a result: the last one was cut off.
    if (job.tries >= MAX_TRIES || job.restarts >= MAX_TRIES) return this.giveUp(job);
    const tries = job.tries + 1;
    await commit(this.storage, { [JOB]: { ...job, tries } });
    this.busy = true;
    try {
      if (job.step === 'file') await this.file({ ...job, tries });
      else if (job.step === 'read') await readStep(this.readHost(), { ...job, tries });
      else await this.prepare({ ...job, tries });
    } catch (error) {
      if (tries >= MAX_TRIES) return await this.giveUp(job);
      this.log('alerts-retried', job.input, { step: job.step });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private credentials(): AppCredentials {
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = this.env;
    if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) throw new Error('the App credentials are missing');
    return { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };
  }

  /** The installation object, for the calls of one step, which may make `objects` of them. */
  private store(objects = 3): Store {
    if (!this.env.INSTALLATIONS) throw new Error('a Durable Object binding is missing');
    return { objects: this.env.INSTALLATIONS, budget: new Budget(0, objects) };
  }

  private readHost(): ReadHost {
    return {
      store: (objects) => this.store(objects),
      credentials: () => this.credentials(),
      token: (input) => this.token(input),
      save: (job) => commit(this.storage, { [JOB]: job }),
      more: () => this.storage.setAlarm(Date.now()),
      toPrepare: (input) => this.toPrepare(input),
      end: (input) => this.end(input),
      log: (reason, input, fields) => this.log(reason, input, fields),
    };
  }

  private async token({ function: name, installationId, repositoryId }: AlertJobInput): Promise<string> {
    const issued = await installationTokenFor(this.credentials(), installationId, [repositoryId], { ...PERMISSIONS[name] });
    if (!issued.ok) throw new CallFailed('GitHub App token could not be minted', issued);
    return issued.data;
  }

  /** Persists the `prepare` step, without its journal, and sets the alarm that runs it. */
  private async toPrepare(input: AlertJobInput): Promise<void> {
    const next: JobRecord = { input, step: 'prepare', tries: 0, restarts: 0 };
    await commit(this.storage, { [JOB]: next }, await this.journalKeys());
    await this.storage.setAlarm(Date.now());
  }

  private async journalKeys(): Promise<string[]> {
    return [...(await this.storage.list({ prefix: `${JOURNAL}:` })).keys()];
  }

  /** Keeps nothing, unless the job was woken during this step: an alert may then wait unread. */
  private async end(input: AlertJobInput): Promise<void> {
    if (await this.storage.get<number>(WAKES) !== this.seen) return this.toPrepare(input);
    // This also removes the alarm.
    await this.storage.deleteAll();
  }

  /**
   * Drops the batch, so that a redelivery can file its alerts, and goes on with what else waits.
   * When the installation object cannot be reached, the alerts stay for the next delivery.
   */
  private async giveUp(job: JobRecord): Promise<void> {
    this.log('alerts-given-up', job.input, { step: job.step });
    if (job.step === 'read') {
      // A record that the claim made from nothing is no proof that the repository is installed.
      if (job.created && !job.checked) {
        try {
          await releaseAlertScan(job.input.installationId, this.store(), job.input, job.stamp);
        } catch {
          // The record stays, and is tried again at the next event of the repository.
        }
      }
      return this.end(job.input);
    }
    if (!job.batch) return this.end(job.input);
    try {
      await settleAlerts(job.input.installationId, this.store(), job.input, settled(job.batch), false);
    } catch {
      return this.end(job.input);
    }
    await this.toPrepare(job.input);
  }

  private async prepare(job: Extract<JobRecord, { step: 'prepare' }>): Promise<void> {
    const { input } = job;
    const { installationId, repositoryId } = input;
    const store = this.store();
    const waiting = await waitingAlerts(installationId, store, input);
    const { owner, paused } = waiting;
    const fullName = input.fullName ?? waiting.fullName;
    if (owner && fullName && !job.batch && waiting.scan === 'due') {
      // The function started to apply, or an earlier read has to be tried again: read first.
      const next: ReadJob = { input: { ...input, fullName }, step: 'read', tries: 0, restarts: 0, stamp: crypto.randomUUID(), next: null, checked: false, created: false };
      await commit(this.storage, { [JOB]: next });
      await this.storage.setAlarm(Date.now());
      return;
    }
    if (!owner || !fullName || !waiting.alerts.length) return this.end(input);
    const batch = job.batch && stillWaiting(job.batch, waiting.alerts) ? job.batch : batchOf(input.function, waiting.alerts);
    await commit(this.storage, { [JOB]: { ...job, batch } });

    const token = await this.token(input);
    const repository = { installationId, repositoryId, fullName };
    const admin = await ownerStillAdmin(this.credentials(), repository, owner, token);
    if (!admin.ok) {
      if (admin.reason !== 'inactive') throw new CallFailed('the owner\'s permission could not be read', admin);
      this.log('alerts-setting-inactive', input);
      await setPause(installationId, store, input.function, repositoryId, owner.id);
      await settleAlerts(installationId, store, input, settled(waiting), false);
      return this.end(input);
    }
    if (paused) await setPause(installationId, store, input.function, repositoryId, null);
    // The alerts of the read go to the function's owner: they do not name the commit of a pull request.
    const read = batch.alerts[0]?.origin === 'read';
    const commits = [...new Set(batch.alerts.flatMap(({ alert }) => alert.commit ?? []))];
    const assignee = read ? null : await alertAssignee(token, repository, commits);

    // Read again: an alert dismissed while the Assignee was found is not filed.
    const latest = await waitingAlerts(installationId, store, input);
    if (!latest.owner) return this.end(input);
    if (!stillWaiting(batch, latest.alerts)) return this.toPrepare(input);
    const next: JobRecord = {
      input,
      step: 'file',
      tries: 0,
      restarts: 0,
      batch,
      fullName,
      setter: owner,
      assignee,
      request: latest.request,
    };
    await commit(this.storage, { [JOB]: next });
    await this.storage.setAlarm(Date.now());
  }

  private async file(job: Extract<JobRecord, { step: 'file' }>): Promise<void> {
    const { input, batch, fullName, setter, assignee, request } = job;
    const { installationId } = input;
    const store = this.store();
    // The function may have been turned off, or the repository removed, since `prepare`.
    if (!(await waitingAlerts(installationId, store, input)).owner) return this.end(input);

    const stored = await readBlob<JournalEntry[]>(this.storage, JOURNAL);
    const journal = stored?.value ?? [];
    let saved = stored?.chunks ?? 0;
    const persist = async () => {
      const { values, keys, chunks } = blobWrites(JOURNAL, journal, saved);
      saved = chunks;
      await commit(this.storage, values, keys);
    };
    const { client, halted } = journaledClient({ token: () => this.token(input), journal, budget: MAX_STEP_CALLS, persist });
    const { title, body, comment } = requestText(input.function, batch.alerts.map((entry) => entry.alert));
    const subject: Subject = { title, body, comment, assignee: assignee ?? undefined };
    const run = {
      marker: `<!-- nibfin-plus:${input.function} ${batch.id} -->`,
      since: new Date(Date.parse(batch.startedAt) - SINCE_MARGIN_MS).toISOString(),
    };
    const unit = async (): Promise<Filed> => {
      const started = await startFiling({ client, repository: fullName, assignee: setter.login, run, setter, subjects: [subject] });
      if ('failed' in started) return started.failed[0] as Filed;
      if (request !== null) await useLastRequest(started.context, title, request);
      return fileSubject(started.context, subject);
    };
    const outcome = await Promise.race([unit().then((filed) => ({ filed })), halted]);
    if ('filed' in outcome) {
      const { decision, number } = outcome.filed;
      const filed = decision !== 'failed';
      this.log(filed ? 'alerts-filed' : 'alerts-filing-failed', input, {
        decision,
        issue: number ?? null,
        alerts: batch.alerts.length,
      });
      // Saved first, so that a step run again after settling answers its writes from the journal.
      await persist();
      await settleAlerts(installationId, store, input, settled(batch), filed, number ?? null);
      return this.toPrepare(input);
    }
    if (outcome.halt === 'error') throw outcome.error;
    if (outcome.halt === 'mismatch') {
      await commit(this.storage, { [JOB]: { ...job, tries: 0, restarts: job.restarts + 1 } }, await this.journalKeys());
    } else {
      await persist();
      await commit(this.storage, { [JOB]: { ...job, tries: 0 } });
    }
    await this.storage.setAlarm(Date.now());
  }

  /** One JSON line of fixed reasons, ids, counts and statuses: never a token or text of an alert. */
  private log(reason: string, input: AlertJobInput, fields: Record<string, unknown> = {}): void {
    const { installationId: installation, repositoryId: repository } = input;
    console.log(JSON.stringify({ reason, function: input.function, installation, repository, ...fields }));
  }
}
