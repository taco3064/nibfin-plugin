/*
 * The durable job that files one completed nibfin-e2e run attempt. The `workflow_run` webhook only
 * hands the run over; the job then advances one persisted step per alarm, so that no single
 * invocation has to read the whole run and file every batch within one invocation's limits. The
 * steps are those of `fileE2eRun`: read the run, read each artifact, decide the `Job failed`
 * requests, file each batch, finish. A batch is filed in steps too: what its subjects share is read
 * once for the run, and each subject is filed by its own steps, each making a bounded number of
 * GitHub calls however many subjects and earlier requests the run has.
 */
import {
  artifactLine,
  failedJobs,
  logBatch,
  logDecision,
  MAX_ARTIFACT_BYTES,
  planRun,
  readRunArtifact,
  type Artifact,
  type Batch,
  type E2eLine,
  type E2eRun,
  type FilingMode,
  type Job,
  type Plan,
  type Read,
  type ReadSummary,
} from './e2e-run.ts';
import { fileSubject } from './file.ts';
import { loadContext, readShared, saveContext, type SavedContext } from './context.ts';
import { CallFailed, filingClient, filingProblem, startFiling, type Carry, type Filed, type Subject } from './index.ts';
import { journaledClient, type Halt, type JournalEntry } from './journal.ts';
import type { SharedReads } from './types.ts';
import { downloadArtifact, installationToken, type AppCredentials, type Failure } from '../github/app.ts';

/** How many invocations of one step may start before the job gives up on it. */
export const MAX_TRIES = 5;
/** Parsed subjects are stored as text in pieces this long, so that no value nears the storage limit. */
export const CHUNK = 1024 * 1024;
/** The most keys one storage call takes. */
const MAX_KEYS = 128;
/**
 * The most live GitHub calls one filing step starts, each counted at its worst case of four
 * fetches. With the token's own two calls (eight fetches at worst) a step then makes at most
 * 8 + 8 × 4 = 40 subrequests, under the 50 a Workers Free invocation may make.
 */
export const MAX_STEP_CALLS = 8;
/**
 * The format of the state a filing step stores between invocations (the shared reads, the saved
 * context and the journal). Raise it by one in any change that can alter the order of the calls
 * that the filing rules (`file.ts` and the modules it imports), `client.ts` or `journal.ts` make, what `project` keeps of an answer, or the shape
 * of that stored state: a step that finds another format starts the batch over, which is safe.
 */
export const STATE_FORMAT = 3;

/** What the webhook hands over. It holds no credential. */
export type JobInput = {
  repository: string;
  delivery: string | null;
  run: E2eRun;
  assignee: string;
  mode: FilingMode;
};

type Cursor =
  | { step: 'read-run' }
  | { step: 'read-artifact'; index: number }
  | { step: 'failed-jobs' }
  /** `at` is the subject being filed, or `start` before the first; a cursor without it is at `start`. */
  | { step: 'file-batch'; index: number; at?: 'start' | number }
  | { step: 'finish' };

type JobRecord = {
  input: JobInput;
  status: 'running' | 'finished' | 'given-up';
  cursor: Cursor;
  /** How many invocations of the current step have started. */
  tries: number;
  /**
   * How many times the current batch was restarted because a journal did not fit the rules. Such a
   * step fails, but the steps between those failures succeed, so `tries` alone would never end it.
   */
  restarts?: number;
};

/** The part of a Durable Object's storage the job uses. */
export type JobStorage = {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list(options: { prefix: string }): Promise<Map<string, unknown>>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
};

export type JobState = { storage: JobStorage };

export type JobEnv = { GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string };

type ReadMeta = { state: Read['state']; problem: string | null; marker: string | null; count: number; chunks: number };

/** Which key holds what; every key but `job` goes when the job finishes. */
const JOB = 'job';
const PLAN = 'run';
const FAILURES = 'failures';
const CARRY = 'carry';
const meta = (index: number) => `read:${index}`;
const chunk = (index: number, k: number) => `subjects:${index}:${k}`;
const SHARED = 'shared';
const CTX = 'ctx';
const JOURNAL = 'journal';
/** What a batch in progress keeps; a restart of the batch drops it all. */
const STATE_PREFIXES = [`${SHARED}:`, `${CTX}:`, `${JOURNAL}:`];
const BULKY_PREFIXES = ['read:', 'subjects:', ...STATE_PREFIXES];

type StepResult =
  | {
    put?: Record<string, unknown>;
    /** Keys deleted in the same commit. */
    del?: string[];
    /** Runs once the step's result is stored. */
    after?: () => void;
    next: Cursor;
  }
  | { done: true };

export type BlobMeta = { format: number; chunks: number };

/** A value stored as JSON text in pieces under `<prefix>:<k>`, with its format and piece count in `<prefix>:meta`. */
export async function readBlob<T>(storage: JobStorage, prefix: string): Promise<{ value: T; chunks: number } | undefined> {
  const stored = await storage.get<BlobMeta>(`${prefix}:meta`);
  if (!stored) return undefined;
  let text = '';
  for (let k = 0; k < stored.chunks; k += 1) text += await storage.get<string>(`${prefix}:${k}`);
  return { value: JSON.parse(text) as T, chunks: stored.chunks };
}

/** The writes that store `value` as a blob, and the keys of the pieces of the `previous` version that it no longer needs. */
export function blobWrites(prefix: string, value: unknown, previous: number): { values: Record<string, unknown>; keys: string[]; chunks: number } {
  const parts = slices(JSON.stringify(value));
  const values: Record<string, unknown> = { [`${prefix}:meta`]: { format: STATE_FORMAT, chunks: parts.length } satisfies BlobMeta };
  for (const [k, text] of parts.entries()) values[`${prefix}:${k}`] = text;
  const keys: string[] = [];
  for (let k = parts.length; k < previous; k += 1) keys.push(`${prefix}:${k}`);
  return { values, keys, chunks: parts.length };
}

/** Writes `values` and deletes `keys` in calls that are issued together, so that storage commits them atomically. */
export async function commit(storage: JobStorage, values: Record<string, unknown>, keys: string[] = []): Promise<void> {
  const calls: Promise<unknown>[] = [];
  const entries = Object.entries(values);
  for (let at = 0; at < entries.length; at += MAX_KEYS) {
    calls.push(storage.put(Object.fromEntries(entries.slice(at, at + MAX_KEYS))));
  }
  for (let at = 0; at < keys.length; at += MAX_KEYS) calls.push(storage.delete(keys.slice(at, at + MAX_KEYS)));
  await Promise.all(calls);
}

/** The text cut into pieces of at most `CHUNK` characters; empty text has none. */
function slices(text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += CHUNK) out.push(text.slice(at, at + CHUNK));
  return out;
}

const trimJob = (job: Job): Job => ({
  name: job.name,
  conclusion: job.conclusion,
  started_at: job.started_at,
  run_attempt: job.run_attempt,
  runner_name: job.runner_name,
  html_url: job.html_url,
  steps: job.steps?.map((s) => ({ name: s.name, conclusion: s.conclusion })),
});

const trimArtifact = (a: Artifact): Artifact => ({ id: a.id, name: a.name, expired: a.expired, created_at: a.created_at });

/** The failure to report for an error: the one a call carried, or an unexpected one. */
const failureOf = (error: unknown): Failure =>
  error instanceof CallFailed ? error.failure : { ok: false, reason: 'github-api-failed', step: 'filing', status: null };

/** The durable object that files one run attempt. */
export class FilingJob {
  private readonly state: JobState;
  private readonly env: JobEnv;
  /** Whether a step is running now; a redelivery then leaves the job alone. */
  private busy = false;

  constructor(state: JobState, env: JobEnv) {
    this.state = state;
    this.env = env;
  }

  /** The handoff: the run's input as JSON. Starts the job, or continues one that has not finished. */
  async fetch(request: Request): Promise<Response> {
    const { storage } = this.state;
    const input = await request.json() as JobInput;
    const stored = await storage.get<JobRecord>(JOB);
    let found: string = stored?.status ?? 'new';
    if (stored?.status === 'finished') {
      // The same mode has nothing left to file. A different mode, such as write after log, starts over.
      found = input.mode === stored.input.mode ? 'finished' : 'restarted';
    }
    if (found === 'new' || found === 'restarted') {
      await commit(storage, { [JOB]: { input, status: 'running', cursor: { step: 'read-run' }, tries: 0 } satisfies JobRecord });
      await storage.setAlarm(Date.now());
    } else if (stored && found !== 'finished') {
      // A running step is left alone; otherwise the job goes on from its persisted step.
      if (this.busy) found = 'busy';
      else if (input.mode !== stored.input.mode) {
        // A job goes on only in the mode it started in; another mode starts over with the earlier state cleared.
        found = 'restarted';
        const keys = [PLAN, FAILURES, CARRY, ...(await this.keysWithPrefixes())];
        await commit(storage, { [JOB]: { input, status: 'running', cursor: { step: 'read-run' }, tries: 0 } satisfies JobRecord }, keys);
        await storage.setAlarm(Date.now());
      } else {
        await commit(storage, { [JOB]: { ...stored, input: { ...stored.input, delivery: input.delivery }, status: 'running', tries: 0, restarts: 0 } satisfies JobRecord });
        if ((await storage.getAlarm()) === null) await storage.setAlarm(Date.now());
      }
    }
    this.log('filing-job-accepted', input, { step: stored?.cursor.step ?? null, found });
    return new Response('accepted', { status: 202 });
  }

  /** Runs the next step. A failure is thrown again, so that the platform retries the alarm. */
  async alarm(): Promise<void> {
    const { storage } = this.state;
    const job = await storage.get<JobRecord>(JOB);
    if (!job || job.status !== 'running') return;
    const { input, cursor } = job;
    // The invocations that started this step all ended without a result: the last one was cut off.
    if (job.tries >= MAX_TRIES || (job.restarts ?? 0) >= MAX_TRIES) return this.giveUp(job, null);
    const tries = job.tries + 1;
    await commit(storage, { [JOB]: { ...job, tries } });
    this.busy = true;
    try {
      const result = await this.step(input, cursor);
      if ('done' in result) {
        const keys = [PLAN, FAILURES, CARRY, ...(await this.keysWithPrefixes())];
        await commit(storage, { [JOB]: { ...job, status: 'finished', tries: 0 } }, keys);
        return;
      }
      const sameBatch = cursor.step === 'file-batch' && result.next.step === 'file-batch' && result.next.index === cursor.index;
      const next = { ...job, cursor: result.next, tries: 0, ...(sameBatch ? {} : { restarts: 0 }) };
      await commit(storage, { ...result.put, [JOB]: next }, result.del);
      await storage.setAlarm(Date.now());
      result.after?.();
      this.log('filing-step-done', input, { step: cursor.step });
    } catch (error) {
      const failure = failureOf(error);
      if (tries >= MAX_TRIES) return this.giveUp(job, failure);
      this.log('filing-step-retried', input, { step: cursor.step, status: failure.status, failed: failure.step });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private async giveUp(job: JobRecord, failure: Failure | null): Promise<void> {
    // The step may have moved the cursor before it failed, so the stored record is the one to keep.
    const current = await this.state.storage.get<JobRecord>(JOB) as JobRecord;
    await commit(this.state.storage, { [JOB]: { ...current, status: 'given-up' } });
    const { step } = job.cursor;
    this.log('filing-given-up', job.input, { step, status: failure?.status ?? null, failed: failure?.step ?? null });
  }

  private async keysWithPrefixes(prefixes = BULKY_PREFIXES): Promise<string[]> {
    const keys: string[] = [];
    for (const prefix of prefixes) keys.push(...(await this.state.storage.list({ prefix })).keys());
    return keys;
  }

  /** One JSON line of fixed reasons, statuses and identifiers: never a token, a body or a message. */
  private log(reason: string, input: JobInput, fields: Record<string, unknown> = {}): void {
    const { repository, delivery, run } = input;
    console.log(JSON.stringify({ reason, step: null, status: null, ...fields, delivery, repository, run: run.id, attempt: run.attempt }));
  }

  /** The e2e lines of a step, with the run's identifiers merged in. */
  private lineOf(input: JobInput) {
    const { repository, delivery, run } = input;
    return (line: E2eLine) => console.log(JSON.stringify({ ...line, delivery, repository, run: run.id, attempt: run.attempt }));
  }

  private async step(input: JobInput, cursor: Cursor): Promise<StepResult> {
    const { storage } = this.state;
    const { repository, run } = input;
    const credentials = this.env.GITHUB_APP_ID && this.env.GITHUB_APP_PRIVATE_KEY
      ? { GITHUB_APP_ID: this.env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: this.env.GITHUB_APP_PRIVATE_KEY }
      : null;
    // A new token for each step that needs one, kept in this step only. Issues in the owner's other
    // repositories may cover requests, so it is not limited to this repository.
    let minted: Promise<string> | undefined;
    const token = () => minted ??= (async () => {
      const result = credentials
        ? await installationToken(credentials as AppCredentials, repository, { permissions: { issues: 'write', actions: 'read' } })
        : { ok: false, reason: 'app-key-invalid', step: null, status: null } as const;
      if (!result.ok) throw new CallFailed('GitHub App token could not be minted', result);
      return result.data;
    })();
    const client = async () => filingClient(await token());
    const log = this.lineOf(input);
    const plan = async () => await storage.get<Plan>(PLAN) as Plan;

    switch (cursor.step) {
      case 'read-run': {
        const path = `/repos/${repository}/actions/runs/${run.id}`;
        const gh = await client();
        const artifacts = await gh.list<Artifact>(`${path}/artifacts`, 'artifacts');
        const jobs = await gh.list<Job>(`${path}/jobs?filter=latest`, 'jobs');
        // Every job listed as latest reports the run's newest attempt, even one that attempt did not
        // run again. So a higher number means a newer attempt, which files the run when it completes.
        if (jobs.some((job) => (job.run_attempt ?? 0) > run.attempt)) {
          this.log('filing-superseded', input);
          return { done: true };
        }
        const planned = planRun(artifacts, jobs);
        const items = planned.items.map(({ name, artifact, job }) => ({
          name,
          artifact: artifact && trimArtifact(artifact),
          job: job && trimJob(job),
        }));
        const carry: Carry = { records: [] };
        return { put: { [PLAN]: { owed: planned.owed, items }, [CARRY]: carry }, next: items.length ? { step: 'read-artifact', index: 0 } : { step: 'failed-jobs' } };
      }
      case 'read-artifact': {
        const { index } = cursor;
        const { items } = await plan();
        const { name, artifact, job } = items[index] as Plan['items'][number];
        const download = async (id: number) => {
          const archive = await downloadArtifact(await token(), repository, id, MAX_ARTIFACT_BYTES);
          if (!archive.ok) {
            console.log(JSON.stringify({ reason: archive.reason, step: archive.step, status: archive.status, delivery: input.delivery, repository, run: run.id, attempt: run.attempt }));
          }
          return archive;
        };
        const read = await readRunArtifact({ run, download }, artifact, job);
        log(artifactLine(name, read));
        const subjects = read.state === 'usable' ? slices(JSON.stringify(read.file.requests)) : [];
        const stored: ReadMeta = {
          state: read.state,
          problem: read.state === 'usable' ? null : read.problem,
          marker: read.state === 'usable' ? read.file.marker : null,
          count: read.state === 'usable' ? read.file.requests.length : 0,
          chunks: subjects.length,
        };
        const put: Record<string, unknown> = { [meta(index)]: stored };
        for (const [k, text] of subjects.entries()) put[chunk(index, k)] = text;
        return { put, next: index + 1 < items.length ? { step: 'read-artifact', index: index + 1 } : { step: 'failed-jobs' } };
      }
      case 'failed-jobs': {
        const { items, owed } = await plan();
        const reads: ReadSummary[] = [];
        for (const [index, { name, job }] of items.entries()) {
          const { state, problem } = await storage.get<ReadMeta>(meta(index)) as ReadMeta;
          reads.push({ name, job, state, problem });
        }
        const batch = await failedJobs({ client, repository, run, owed, log }, reads);
        return { put: { [FAILURES]: batch.entries }, next: await this.nextBatch(items.length, 0, batch.entries.length) };
      }
      case 'file-batch': {
        const { index } = cursor;
        const { items } = await plan();
        const batch = await this.loadBatch(input, items, index);
        if (input.mode === 'log') {
          logBatch(batch, log);
          return { next: await this.nextBatch(items.length, index + 1) };
        }
        return this.fileStep(input, items, cursor, batch, token, log);
      }
      case 'finish':
        this.log('filing-finished', input);
        return { done: true };
    }
  }

  /**
   * One step of filing a write-mode batch. The batch is filed as units of work: its start (what the
   * run and the batch share, then the context) and then each subject. A unit runs through a
   * journaled client, so it can span several steps, each making at most `MAX_STEP_CALLS` live calls.
   */
  private async fileStep(
    input: JobInput,
    items: Plan['items'],
    cursor: Extract<Cursor, { step: 'file-batch' }>,
    batch: Batch,
    token: () => Promise<string>,
    log: (line: E2eLine) => void,
  ): Promise<StepResult> {
    const { storage } = this.state;
    const { index } = cursor;
    const at = cursor.at ?? 'start';
    if (await this.staleFormat(at !== 'start')) return this.restartBatch(input, index, 'format');

    const subjects = batch.entries.map((e) => e.subject);
    const target = { repository: input.repository, assignee: input.assignee, run: { marker: batch.marker, since: input.run.since } };
    const journalKeys = () => this.keysWithPrefixes([`${JOURNAL}:`]);
    /** The batch is over with these decisions: the next batch is next. */
    const ended = async (filed: Filed[], extra: { put?: Record<string, unknown>; del?: string[] } = {}): Promise<StepResult> => ({
      put: extra.put,
      del: [...(extra.del ?? []), ...(await journalKeys())],
      next: await this.nextBatch(items.length, index + 1),
      after: () => filed.forEach((decision, i) => logDecision(batch.entries[i] as Batch['entries'][number], decision, log)),
    });

    if (at === 'start') {
      const problem = filingProblem({ ...target, subjects });
      if (problem) return ended(problem);
    }

    const carry = await storage.get<Carry>(CARRY) as Carry;
    const shared = await readBlob<SharedReads>(storage, SHARED);
    const savedContext = await readBlob<SavedContext>(storage, CTX);
    const stored = await readBlob<JournalEntry[]>(storage, JOURNAL);
    const journal = stored?.value ?? [];
    let saved = stored?.chunks ?? 0;
    const persist = async () => {
      const { values, keys, chunks } = blobWrites(JOURNAL, journal, saved);
      saved = chunks;
      await commit(storage, values, keys);
    };
    const { client, halted } = journaledClient({ token, journal, budget: MAX_STEP_CALLS, persist });

    /** Runs a unit of work until it ends or the journaled client halts it. */
    const attempt = async <T>(unit: () => Promise<T>): Promise<{ result: T } | Halt> =>
      Promise.race([unit().then((result) => ({ result })), halted]);
    const stopped = async (halt: Halt): Promise<StepResult> => {
      if (halt.halt === 'error') throw halt.error;
      if (halt.halt === 'mismatch') {
        // The rules did not make the calls the journal recorded. Start the batch from fresh state, and fail the step.
        const restart = await this.restartBatch(input, index, 'mismatch');
        const record = await storage.get<JobRecord>(JOB) as JobRecord;
        await commit(storage, { [JOB]: { ...record, cursor: restart.next, restarts: (record.restarts ?? 0) + 1 } }, restart.del);
        throw new Error('the journal does not fit the filing rules');
      }
      const { values, keys } = blobWrites(JOURNAL, journal, saved);
      return { put: values, del: keys, next: { step: 'file-batch', index, at } };
    };

    if (at === 'start') {
      let read = shared?.value;
      const titles = read ? [] : await this.runTitles(input, items);
      const gh = client;
      const outcome = await attempt(() => startFiling(
        { client: gh, ...target, subjects, carry },
        read ?? (async () => (read = await readShared({ gh, ...target }, titles))),
      ));
      if ('halt' in outcome) return stopped(outcome);
      if ('failed' in outcome.result) return ended(outcome.result.failed);
      const { context } = outcome.result;
      const written = blobWrites(CTX, saveContext(context), 0);
      const fresh = shared ? undefined : blobWrites(SHARED, read, 0);
      return { put: { ...written.values, ...fresh?.values }, del: await journalKeys(), next: { step: 'file-batch', index, at: 0 } };
    }

    // A subject's step has both, or the batch was restarted above.
    const { value: sharedReads, chunks: sharedChunks } = shared as NonNullable<typeof shared>;
    const { value: contextValue, chunks: contextChunks } = savedContext as NonNullable<typeof savedContext>;
    const entry = batch.entries[at] as Batch['entries'][number];
    const outcome = await attempt(async () => {
      const ctx = loadContext(contextValue, { gh: client, ...target }, carry);
      return { ctx, filed: await fileSubject(ctx, entry.subject) };
    });
    if ('halt' in outcome) return stopped(outcome);
    const { ctx, filed } = outcome.result;
    const put: Record<string, unknown> = { [CARRY]: carry };
    const del = await journalKeys();
    // The earlier requests this subject read are shared with the rest of the run.
    if (ctx.settled && 'ok' in ctx.settled && !sharedReads.earlier) {
      const writes = blobWrites(SHARED, { ...sharedReads, earlier: [...ctx.settled.map] }, sharedChunks);
      Object.assign(put, writes.values);
      del.push(...writes.keys);
    }
    const last = at + 1 >= subjects.length;
    if (last) del.push(...await this.keysWithPrefixes([`${CTX}:`]));
    else {
      const writes = blobWrites(CTX, saveContext(ctx), contextChunks);
      Object.assign(put, writes.values);
      del.push(...writes.keys);
    }
    return {
      put,
      del,
      next: last ? await this.nextBatch(items.length, index + 1) : { step: 'file-batch', index, at: at + 1 },
      after: () => logDecision(entry, filed, log),
    };
  }

  /** Whether stored state of a batch in progress is of another format, or lacks what a subject's step needs. */
  private async staleFormat(needsContext: boolean): Promise<boolean> {
    const { storage } = this.state;
    const formats = await Promise.all([SHARED, CTX, JOURNAL].map((prefix) => storage.get<BlobMeta>(`${prefix}:meta`)));
    return formats.some((stored) => stored && stored.format !== STATE_FORMAT) || (needsContext && (!formats[0] || !formats[1]));
  }

  /** The batch starts over from fresh reads: what it kept goes, and the persisted `carry` stays. */
  private async restartBatch(input: JobInput, index: number, cause: 'format' | 'mismatch'): Promise<Extract<StepResult, { next: Cursor }>> {
    this.log('filing-batch-restarted', input, { step: 'file-batch', cause });
    return { del: await this.keysWithPrefixes(STATE_PREFIXES), next: { step: 'file-batch', index, at: 'start' } };
  }

  /** Every title that the run's batches file. */
  private async runTitles(input: JobInput, items: Plan['items']): Promise<string[]> {
    const { storage } = this.state;
    const titles = new Set<string>();
    for (let index = 0; index <= items.length; index += 1) {
      if (index < items.length && !(await storage.get<ReadMeta>(meta(index)) as ReadMeta).count) continue;
      for (const { subject } of (await this.loadBatch(input, items, index)).entries) titles.add(subject.title);
    }
    return [...titles];
  }

  /** The batch at `index`: a usable file's requests for an artifact, and the `Job failed` requests after the last. */
  private async loadBatch(input: JobInput, items: Plan['items'], index: number): Promise<Batch> {
    const { storage } = this.state;
    if (index === items.length) {
      const entries = await storage.get<Batch['entries']>(FAILURES) as Batch['entries'];
      return { marker: `<!-- nibfin-e2e:run ${input.run.id} -->`, entries };
    }
    const stored = await storage.get<ReadMeta>(meta(index)) as ReadMeta;
    let text = '';
    for (let k = 0; k < stored.chunks; k += 1) text += await storage.get<string>(chunk(index, k));
    const subjects = JSON.parse(text) as Subject[];
    const name = (items[index] as Plan['items'][number]).name;
    return { marker: stored.marker as string, entries: subjects.map((subject) => ({ artifact: name, subject })) };
  }

  /** The step after the batches before `from`: the next batch with requests in it, or the end. */
  private async nextBatch(artifacts: number, from: number, failures?: number): Promise<Cursor> {
    const { storage } = this.state;
    for (let index = from; index < artifacts; index += 1) {
      const stored = await storage.get<ReadMeta>(meta(index)) as ReadMeta;
      if (stored.count) return { step: 'file-batch', index };
    }
    if (from > artifacts) return { step: 'finish' };
    const count = failures ?? (await storage.get<unknown[]>(FAILURES) as unknown[]).length;
    return count ? { step: 'file-batch', index: artifacts } : { step: 'finish' };
  }
}
