/*
 * The durable job that files a repository's Dependency updates request (Proposal R13.18 to R13.20),
 * one object for each installation and repository. A wake says that a gated pass happened on the
 * default branch. The job then advances one persisted step per alarm: `prepare` checks the gate
 * against the repository's current `.nibfin/settings.json`, the 30 days since the last request and
 * that the enabling admin is still admin, and `file` writes the request through a journaled client,
 * unless a request with the title or an Issue split from the last one is still open. A step that
 * fails runs again, at most `MAX_TRIES` times; the next gated pass then starts again. The alarm only
 * runs the next step of a wake already received: no timer or polling starts a check.
 */
import { useLastRequest } from '../alerts/job.ts';
import { CallFailed } from '../filing/client.ts';
import { fileSubject } from '../filing/file.ts';
import { startFiling } from '../filing/index.ts';
import { blobWrites, commit, MAX_STEP_CALLS, MAX_TRIES, readBlob, type JobStorage } from '../filing/job.ts';
import { journaledClient, type JournalEntry } from '../filing/journal.ts';
import { runText, type Filed, type Subject } from '../filing/types.ts';
import { installationTokenFor, readNibfinConfig, type AppCredentials } from '../github/app.ts';
import { Budget } from '../settings/budget.ts';
import type { Owner } from '../settings/defaults.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { ownerStillAdmin } from '../settings/mapping.ts';
import { recordUpdates, setPause, updatesFiled, updatesGate, type ObjectNamespace, type Store } from '../settings/store.ts';
import { gateOf, type UpdatesSection } from '../settings/updates.ts';
import { openSplit } from './split.ts';
import { BODY, TITLE } from './text.ts';

export type UpdatesJobStorage = JobStorage & { deleteAll(): Promise<void> };

export type UpdatesJobEnv = {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  INSTALLATIONS?: ObjectNamespace;
};

/** What a job files for: one repository of one installation. */
export type UpdatesJobInput = { installationId: number; repositoryId: number; fullName: string };

/** A wake: the repository, and the gated pass that arrived, `verify` or `run:<workflow path>`. */
export type UpdatesWake = UpdatesJobInput & { trigger: string };

/** The permissions of the job's tokens, which are limited to one repository. */
const PERMISSIONS = { contents: 'read', issues: 'write' } as const;
/** The least time between two requests of one repository. */
export const INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
/** How many distinct triggers a job remembers. */
const MAX_TRIGGERS = 10;
/** How long before the batch started the reads of its own writes reach, for clock differences. */
const SINCE_MARGIN_MS = 60_000;
const NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TRIGGER = /^(verify|run:\.github\/workflows\/.{1,237})$/;

type JobRecord = {
  input: UpdatesJobInput;
  /** Invocations of the current step that have started. */
  tries: number;
  /** Times the filing started over because its journal did not fit the rules. */
  restarts: number;
} & (
  | { step: 'prepare' }
  | { step: 'file'; batch: { id: string; startedAt: string }; owner: Owner; last: number | null }
);

/** What one pass of the filing unit decided. */
type Decision = { blocked: 'open' | 'split'; number: number } | { filed: Filed };

const JOB = 'job';
const JOURNAL = 'journal';
/** How many times the job was woken, kept apart so that a running step cannot overwrite it. */
const WAKES = 'wakes';
/** The distinct triggers since the job started, so that a wake during a step is not lost. */
const TRIGGERS = 'triggers';

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export class UpdatesJob {
  private readonly storage: UpdatesJobStorage;
  private readonly env: UpdatesJobEnv;
  /** Whether a step is running now. */
  private busy = false;
  /** The wake count when the running step started. */
  private seen = 0;

  constructor(state: { storage: UpdatesJobStorage }, env: UpdatesJobEnv) {
    this.storage = state.storage;
    this.env = env;
  }

  /** A wake: a gated pass happened on this repository's default branch. */
  async fetch(request: Request): Promise<Response> {
    const wake = await request.json() as Partial<UpdatesWake>;
    const { installationId, repositoryId, fullName, trigger } = wake;
    if (!isPositive(installationId) || !isPositive(repositoryId) || typeof fullName !== 'string' || !NAME.test(fullName)
      || typeof trigger !== 'string' || !TRIGGER.test(trigger)) {
      return new Response('bad input', { status: 400 });
    }
    const input = { installationId, repositoryId, fullName };
    const wakes = (await this.storage.get<number>(WAKES) ?? 0) + 1;
    const triggers = await this.storage.get<string[]>(TRIGGERS) ?? [];
    if (!triggers.includes(trigger) && triggers.length < MAX_TRIGGERS) triggers.push(trigger);
    const job = await this.storage.get<JobRecord>(JOB);
    const fresh: JobRecord = { input, step: 'prepare', tries: 0, restarts: 0 };
    await commit(this.storage, { [WAKES]: wakes, [TRIGGERS]: triggers, ...(job ? {} : { [JOB]: fresh }) });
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
      else await this.prepare({ ...job, tries });
    } catch (error) {
      if (tries >= MAX_TRIES) return await this.giveUp(job);
      this.log('updates-retried', job.input, { step: job.step });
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

  /** The installation object, for the calls of one step. */
  private store(): Store {
    if (!this.env.INSTALLATIONS) throw new Error('a Durable Object binding is missing');
    return { objects: this.env.INSTALLATIONS, budget: new Budget(0, 6) };
  }

  private async token({ installationId, repositoryId }: UpdatesJobInput): Promise<string> {
    const issued = await installationTokenFor(this.credentials(), installationId, [repositoryId], { ...PERMISSIONS });
    if (!issued.ok) throw new CallFailed('GitHub App token could not be minted', issued);
    return issued.data;
  }

  private async journalKeys(): Promise<string[]> {
    return [...(await this.storage.list({ prefix: `${JOURNAL}:` })).keys()];
  }

  /** Persists the `prepare` step, without its journal, and sets the alarm that runs it. */
  private async toPrepare(input: UpdatesJobInput): Promise<void> {
    const next: JobRecord = { input, step: 'prepare', tries: 0, restarts: 0 };
    await commit(this.storage, { [JOB]: next }, await this.journalKeys());
    await this.storage.setAlarm(Date.now());
  }

  /** Keeps nothing, unless the job was woken during this step: a trigger may then wait unread. */
  private async end(input: UpdatesJobInput): Promise<void> {
    if (await this.storage.get<number>(WAKES) !== this.seen) return this.toPrepare(input);
    // This also removes the alarm.
    await this.storage.deleteAll();
  }

  /** Drops the step's work; the next gated pass starts again. */
  private async giveUp(job: JobRecord): Promise<void> {
    this.log('updates-given-up', job.input, { step: job.step });
    return this.end(job.input);
  }

  private settings(input: UpdatesJobInput): Promise<RepositorySettings[]> {
    const { installationId, repositoryId, fullName } = input;
    return repositorySettings(this.env, installationId, [{ id: repositoryId, fullName }], this.store().budget);
  }

  private async prepare(job: Extract<JobRecord, { step: 'prepare' }>): Promise<void> {
    const { input } = job;
    const { installationId, repositoryId, fullName } = input;
    const store = this.store();
    const [settings] = await this.settings(input) as [RepositorySettings];
    const { updates, sections } = settings;
    if (updates.state !== 'on') return this.end(input);
    // A function that is on has an owner and a choice.
    const owner = updates.owner as Owner;
    const { setAt } = updates.choice as UpdatesSection;

    const token = await this.token(input);
    const config = await readNibfinConfig(token, fullName);
    if (!config.ok) throw new CallFailed('the repository\'s settings file could not be read', config);
    const gate = gateOf(config.data, sections.filing);
    if ('missing' in gate) {
      const known = updates.gateLost?.missing;
      if (!known || known.join() !== gate.missing.join()) {
        await updatesGate(installationId, store, repositoryId, setAt, gate.missing);
        this.log('updates-gate-lost', input, { missing: gate.missing });
      }
      return this.end(input);
    }
    if (updates.gateLost) await updatesGate(installationId, store, repositoryId, setAt, null);

    const triggers = await this.storage.get<string[]>(TRIGGERS) as string[];
    const wanted = gate.gate === 'verify' ? 'verify' : `run:${(sections.filing as { workflow: string }).workflow}`;
    // A repository with a `test` stage uses the verification only, so that one change never triggers twice.
    if (!triggers.includes(wanted)) {
      this.log('updates-left-to-other-trigger', input, { gate: gate.gate });
      return this.end(input);
    }

    const filed = await updatesFiled(installationId, store, repositoryId);
    if (filed && Date.now() - Date.parse(filed.at) < INTERVAL_MS) {
      this.log('updates-not-due', input);
      return this.end(input);
    }

    const admin = await ownerStillAdmin(this.credentials(), { installationId, repositoryId, fullName }, owner, token);
    if (!admin.ok) {
      if (admin.reason !== 'inactive') throw new CallFailed('the owner\'s permission could not be read', admin);
      this.log('updates-setting-inactive', input);
      await setPause(installationId, store, 'updates', repositoryId, owner.id);
      return this.end(input);
    }
    if (updates.paused) await setPause(installationId, store, 'updates', repositoryId, null);

    const next: JobRecord = {
      input,
      step: 'file',
      tries: 0,
      restarts: 0,
      batch: { id: crypto.randomUUID(), startedAt: new Date().toISOString() },
      owner,
      last: filed?.number ?? null,
    };
    await commit(this.storage, { [JOB]: next });
    await this.storage.setAlarm(Date.now());
  }

  private async file(job: Extract<JobRecord, { step: 'file' }>): Promise<void> {
    const { input, batch, owner, last } = job;
    const { installationId, repositoryId, fullName } = input;
    const store = this.store();
    // The function may have been turned off, taken over or removed since `prepare`.
    const [settings] = await this.settings(input) as [RepositorySettings];
    if (settings.updates.state !== 'on' || settings.updates.owner?.id !== owner.id) return this.end(input);

    const stored = await readBlob<JournalEntry[]>(this.storage, JOURNAL);
    const journal = stored?.value ?? [];
    let saved = stored?.chunks ?? 0;
    const persist = async () => {
      const { values, keys, chunks } = blobWrites(JOURNAL, journal, saved);
      saved = chunks;
      await commit(this.storage, values, keys);
    };
    const { client, halted } = journaledClient({ token: () => this.token(input), journal, budget: MAX_STEP_CALLS, persist });
    const subject: Subject = { title: TITLE, body: BODY, assignee: owner.login };
    const run = {
      marker: `<!-- nibfin-plus:updates ${batch.id} -->`,
      since: new Date(Date.parse(batch.startedAt) - SINCE_MARGIN_MS).toISOString(),
    };
    const unit = async (): Promise<Decision> => {
      const started = await startFiling({ client, repository: fullName, assignee: owner.login, run, setter: owner, subjects: [subject] });
      if ('failed' in started) return { filed: started.failed[0] as Filed };
      const { context } = started;
      if (last !== null) await useLastRequest(context, TITLE, last);
      // This function never comments: an open request, whoever wrote it, ends the check.
      const open = context.open.get(TITLE);
      if (open && !runText(open.body, run.marker)) return { blocked: 'open', number: open.number };
      if (!open && last !== null) {
        const split = await openSplit(context, fullName, last);
        if (split) return { blocked: 'split', number: split.number };
      }
      return { filed: await fileSubject(context, subject) };
    };
    const outcome = await Promise.race([unit(), halted]);
    if ('blocked' in outcome) {
      this.log(outcome.blocked === 'open' ? 'updates-request-open' : 'updates-split-open', input, { issue: outcome.number });
      return this.end(input);
    }
    if ('filed' in outcome) {
      const { decision, number } = outcome.filed;
      if (decision === 'failed') {
        // The journal would answer the same failure again, so the filing starts over, a limited number of times.
        await commit(this.storage, { [JOB]: { ...job, tries: 0, restarts: job.restarts + 1 } }, await this.journalKeys());
        return this.storage.setAlarm(Date.now());
      }
      // Saved first, so that a step run again after recording answers its writes from the journal.
      await persist();
      await recordUpdates(installationId, store, repositoryId, number as number);
      this.log('updates-filed', input, { decision, issue: number });
      return this.end(input);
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

  /** One JSON line of a fixed reason, ids, a step and counts: never a token or text of an Issue. */
  private log(reason: string, input: UpdatesJobInput, fields: Record<string, unknown> = {}): void {
    const { installationId: installation, repositoryId: repository } = input;
    console.log(JSON.stringify({ reason, installation, repository, ...fields }));
  }
}
