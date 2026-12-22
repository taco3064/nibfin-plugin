/*
 * The durable job that checks one installation's repositories for Language security updates
 * (Proposal R13.24 to R13.26), one object for each installation, one repository at a time. A wake
 * puts the repositories in a queue. The job then advances one persisted step per alarm: `prepare`
 * checks that the function is on and its owner is still admin, and reads the default branch's tree,
 * `read` reads the version files a few at a time, `decide` compares the declarations with the
 * shared release data, and `file` writes the request through a journaled client. Findings that only
 * the Owner can act on (versions set in workflow files, and version lines whose support has ended)
 * go in a second request, filed by a second `file` step after the automatic request's. A step that fails
 * runs again, at most `MAX_TRIES` times; then the repository's check is kept pending, until the next
 * wake of the installation's checks. The alarm only runs the next step of work already received: no
 * timer or polling starts a check.
 */
import { useLastRequest } from '../alerts/job.ts';
import { CallFailed } from '../filing/client.ts';
import { fileSubject } from '../filing/file.ts';
import { startFiling } from '../filing/index.ts';
import { blobWrites, commit, MAX_STEP_CALLS, MAX_TRIES, readBlob, type JobStorage } from '../filing/job.ts';
import { journaledClient, type JournalEntry } from '../filing/journal.ts';
import type { Filed, Subject } from '../filing/types.ts';
import { githubRequest, installationTokenFor, type AppCredentials } from '../github/app.ts';
import type { JobNamespace } from '../index.ts';
import { SHARED } from '../releases/check.ts';
import type { LanguageData } from '../releases/source.ts';
import { Budget } from '../settings/budget.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { ownerStillAdmin } from '../settings/mapping.ts';
import { languageRaised, recordLanguage, setPause, type ObjectNamespace, type Store } from '../settings/store.ts';
import { findings, type Group } from './affected.ts';
import { declaration, isWorkflow, versionFiles, type Declaration, type VersionFile } from './declarations.ts';
import { endedKey, endedLines, type Ended } from './ended.ts';
import { ownerText } from './owner-text.ts';
import { requestText } from './text.ts';
import { goModDeclarations } from './gomod.ts';
import { imageDeclarations } from './images.ts';
import { workflowDeclarations } from './workflows.ts';

export type LanguageJobStorage = JobStorage & { deleteAll(): Promise<void> };

export type LanguageJobEnv = {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  INSTALLATIONS?: ObjectNamespace;
  LANGUAGE_RELEASES?: JobNamespace;
};

/** The permissions of the job's tokens, which are limited to one repository. */
const PERMISSIONS = { contents: 'read', issues: 'write' } as const;
/** The most files read in one step, which bounds its GitHub calls. */
const FILES_PER_STEP = 6;
/** How long before the batch started the reads of its own writes reach, for clock differences. */
const SINCE_MARGIN_MS = 60_000;
const NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A repository waiting for its check. `wakes` counts the asks, so that one made during a check is not lost. */
type Entry = { fullName: string; wakes: number; queuedAt: string; pending?: true };

type Step = 'prepare' | 'read' | 'decide' | 'file';

type JobRecord = {
  repositoryId: number;
  fullName: string;
  /** The `wakes` of the entry when the check started. */
  wakes: number;
  step: Step;
  /** Invocations of the current step that have started. */
  tries: number;
  /** Times the filing started over because its journal did not fit the rules. */
  restarts: number;
  files: VersionFile[];
  /** How many of the files are read. */
  at: number;
  declarations: Declaration[];
  findings: Group[];
  /** The findings for the owner action request: workflow declarations, and the ended lines. */
  ownerFindings?: Group[];
  ended?: Ended[];
  /** Which request the `file` step writes; a record from before the owner action request reads as `request`. */
  filing?: 'request' | 'owner';
  /** The number of the request last written, and of the owner action request last written. */
  request: number | null;
  ownerRequest?: number | null;
  batch: { id: string; startedAt: string };
};

const JOB = 'job';
const JOURNAL = 'journal';
const INSTALLATION = 'installation';
const queueKey = (repositoryId: number) => `queue:${repositoryId}`;

type WakeInput = { installationId: number; repositories: { id: number; fullName: string }[] };
type DropInput = { repositories: number[] | 'all' };

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The text of a Base64 blob. */
function decode(content: string): string {
  const binary = atob(content.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

export class LanguageJob {
  private readonly storage: LanguageJobStorage;
  private readonly env: LanguageJobEnv;
  /** Whether a step is running now. */
  private busy = false;
  private installation = 0;

  constructor(state: { storage: LanguageJobStorage }, env: LanguageJobEnv) {
    this.storage = state.storage;
    this.env = env;
  }

  /** `/wake` asks for checks, `/drop` deletes them. */
  async fetch(request: Request): Promise<Response> {
    const input = await request.json();
    if (new URL(request.url).pathname === '/drop') return this.drop(input as DropInput);
    return this.wake(input as WakeInput);
  }

  private async wake({ installationId, repositories }: WakeInput): Promise<Response> {
    if (!isPositive(installationId) || !Array.isArray(repositories)) return new Response('bad input', { status: 400 });
    const values: Record<string, unknown> = { [INSTALLATION]: installationId };
    const queued = await this.queue();
    // Every pending check is tried again by any wake of this installation.
    for (const [id, entry] of queued) {
      if (entry.pending) values[queueKey(id)] = { fullName: entry.fullName, wakes: entry.wakes, queuedAt: entry.queuedAt };
    }
    for (const { id, fullName } of repositories) {
      if (!isPositive(id) || typeof fullName !== 'string' || !NAME.test(fullName)) continue;
      const known = queued.get(id);
      values[queueKey(id)] = { fullName, wakes: (known?.wakes ?? 0) + 1, queuedAt: known?.queuedAt ?? new Date().toISOString() } satisfies Entry;
    }
    await commit(this.storage, values);
    if (!this.busy && (await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return new Response('accepted', { status: 202 });
  }

  private async drop({ repositories }: DropInput): Promise<Response> {
    if (repositories === 'all') {
      await this.storage.deleteAll();
      return new Response('dropped');
    }
    const job = await this.storage.get<JobRecord>(JOB);
    const keys = repositories.map(queueKey);
    if (job && repositories.includes(job.repositoryId)) keys.push(JOB, ...await this.journalKeys());
    await commit(this.storage, {}, keys);
    return new Response('dropped');
  }

  /** The queued repositories by id. */
  private async queue(): Promise<Map<number, Entry>> {
    const found = await this.storage.list({ prefix: 'queue:' });
    return new Map([...found].map(([key, entry]) => [Number(key.slice('queue:'.length)), entry as Entry]));
  }

  /** Starts the check of the oldest repository that is not pending, when there is one. */
  private async begin(): Promise<JobRecord | null> {
    const waiting = [...await this.queue()].filter(([, entry]) => !entry.pending)
      .sort(([a, x], [b, y]) => x.queuedAt.localeCompare(y.queuedAt) || a - b);
    const head = waiting[0];
    if (!head) return null;
    const job = this.fresh(head[0], head[1]);
    await commit(this.storage, { [JOB]: job });
    return job;
  }

  private fresh(repositoryId: number, { fullName, wakes }: Entry): JobRecord {
    return {
      repositoryId,
      fullName,
      wakes,
      step: 'prepare',
      tries: 0,
      restarts: 0,
      files: [],
      at: 0,
      declarations: [],
      findings: [],
      ownerFindings: [],
      ended: [],
      filing: 'request',
      request: null,
      ownerRequest: null,
      batch: { id: '', startedAt: '' },
    };
  }

  /** Runs the next step. A failure is thrown again, so that the platform retries the alarm. */
  async alarm(): Promise<void> {
    this.installation = await this.storage.get<number>(INSTALLATION) as number;
    const job = await this.storage.get<JobRecord>(JOB) ?? await this.begin();
    if (!job) return;
    // The invocations that started this step all ended without a result: the last one was cut off.
    if (job.tries >= MAX_TRIES || job.restarts >= MAX_TRIES) return this.giveUp(job);
    const tries = job.tries + 1;
    await commit(this.storage, { [JOB]: { ...job, tries } });
    this.busy = true;
    try {
      await this.run({ ...job, tries });
    } catch (error) {
      if (tries >= MAX_TRIES) return await this.giveUp(job);
      this.log('language-check-retried', job);
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private run(job: JobRecord): Promise<void> {
    switch (job.step) {
      case 'prepare':
        return this.prepare(job);
      case 'read':
        return this.read(job);
      case 'decide':
        return this.decide(job);
      default:
        return this.file(job);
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
    return { objects: this.env.INSTALLATIONS, budget: new Budget(0, 3) };
  }

  private async token(repositoryId: number): Promise<string> {
    const issued = await installationTokenFor(this.credentials(), this.installation, [repositoryId], { ...PERMISSIONS });
    if (!issued.ok) throw new CallFailed('GitHub App token could not be minted', issued);
    return issued.data;
  }

  private async read1<T>(token: string, path: string): Promise<T> {
    const answer = await githubRequest({ step: 'config', method: 'GET', path, bearer: token });
    if (!answer.ok) throw new CallFailed('a GitHub read failed', answer);
    return answer.data as T;
  }

  private async journalKeys(): Promise<string[]> {
    return [...(await this.storage.list({ prefix: `${JOURNAL}:` })).keys()];
  }

  /** Persists the next step and sets the alarm that runs it. */
  private async advance(job: JobRecord, next: Partial<JobRecord>): Promise<void> {
    await commit(this.storage, { [JOB]: { ...job, ...next, tries: 0 } });
    await this.storage.setAlarm(Date.now());
  }

  /** Ends the check. When the repository was woken during it, it starts again; otherwise its entry goes. */
  private async finish(job: JobRecord): Promise<void> {
    const entry = (await this.queue()).get(job.repositoryId);
    if (entry && entry.wakes !== job.wakes) {
      await commit(this.storage, { [JOB]: this.fresh(job.repositoryId, entry) }, await this.journalKeys());
    } else {
      await commit(this.storage, {}, [queueKey(job.repositoryId), JOB, ...await this.journalKeys()]);
    }
    await this.more();
  }

  /** Sets the alarm when a check is left to run. */
  private async more(): Promise<void> {
    const left = await this.storage.get<JobRecord>(JOB) ?? [...await this.queue()].find(([, entry]) => !entry.pending);
    if (left) await this.storage.setAlarm(Date.now());
  }

  /** Keeps the repository's check pending, and goes on with the others. */
  private async giveUp(job: JobRecord): Promise<void> {
    this.log('language-check-pending', job);
    const entry = (await this.queue()).get(job.repositoryId);
    // A wake since the check started asks for a fresh one, not a pending one.
    const values = entry?.wakes === job.wakes ? { [queueKey(job.repositoryId)]: { ...entry, pending: true } } : {};
    await commit(this.storage, values, [JOB, ...await this.journalKeys()]);
    await this.more();
  }

  private async prepare(job: JobRecord): Promise<void> {
    const { repositoryId, fullName } = job;
    const store = this.store();
    const [settings] = await repositorySettings(this.env, this.installation, [{ id: repositoryId, fullName }], store.budget) as [RepositorySettings];
    const state = settings.functions.language;
    if (state.state !== 'on') return this.finish(job);

    const token = await this.token(repositoryId);
    const repository = { installationId: this.installation, repositoryId, fullName };
    const admin = await ownerStillAdmin(this.credentials(), repository, state.owner, token);
    if (!admin.ok) {
      if (admin.reason !== 'inactive') throw new CallFailed('the owner\'s permission could not be read', admin);
      this.log('language-setting-inactive', job);
      await setPause(this.installation, store, 'language', repositoryId, state.owner.id);
      return this.finish(job);
    }
    if (state.paused) await setPause(this.installation, store, 'language', repositoryId, null);

    const { default_branch: branch } = await this.read1<{ default_branch?: unknown }>(token, `/repos/${fullName}`);
    if (typeof branch !== 'string' || !branch || branch.length > 255) throw new Error('the default branch is unusable');
    const tree = await this.read1<{ tree?: unknown; truncated?: unknown }>(
      token,
      `/repos/${fullName}/git/trees/${branch.split('/').map(encodeURIComponent).join('/')}?recursive=1`,
    );
    if (!Array.isArray(tree.tree)) throw new Error('the tree answer is unusable');
    if (tree.truncated === true) this.log('language-tree-truncated', job);
    const { files, capped } = versionFiles(tree.tree);
    if (capped) this.log('language-files-capped', job, { files: files.length });
    await this.advance(job, { step: 'read', files, at: 0, declarations: [] });
  }

  private async read(job: JobRecord): Promise<void> {
    const { files, at } = job;
    const slice = files.slice(at, at + FILES_PER_STEP);
    const declarations = [...job.declarations];
    if (slice.length) {
      const token = await this.token(job.repositoryId);
      for (const file of slice) {
        const blob = await this.read1<{ content?: unknown; encoding?: unknown }>(token, `/repos/${job.fullName}/git/blobs/${file.sha}`);
        if (blob.encoding !== 'base64' || typeof blob.content !== 'string') continue;
        const text = decode(blob.content);
        // A workflow file has no language of its own: each set-up input names one.
        if (file.kind === 'container') declarations.push(...imageDeclarations(file.path, text));
        else if (file.kind === 'go.mod') declarations.push(...goModDeclarations(file.path, text));
        else if (file.language === null) declarations.push(...workflowDeclarations(file.path, text));
        else {
          const declared = declaration(file.language, file.path, text);
          if (declared) declarations.push(declared);
        }
      }
    }
    const next = at + slice.length;
    await this.advance(job, { step: next < files.length ? 'read' : 'decide', at: next, declarations });
  }

  /** The stored release data of the languages. */
  private async releaseData(): Promise<LanguageData[]> {
    const releases = this.env.LANGUAGE_RELEASES;
    if (!releases) throw new Error('a Durable Object binding is missing');
    const answer = await releases.get(releases.idFromName(SHARED)).fetch(new Request('https://releases.internal/data'));
    if (!answer.ok) throw new Error('the release data could not be read');
    const { languages } = await answer.json() as { languages?: unknown };
    if (!Array.isArray(languages)) throw new Error('the release data is unusable');
    return languages as LanguageData[];
  }

  private async decide(job: JobRecord): Promise<void> {
    const store = this.store();
    const languages = await this.releaseData();
    if (!languages.length) {
      this.log('language-no-data', job);
      return this.finish(job);
    }
    const raised = await languageRaised(this.installation, store, job.repositoryId);
    const today = new Date().toISOString().slice(0, 10);
    const files = job.declarations.filter(({ path }) => !isWorkflow(path));
    const workflows = job.declarations.filter(({ path }) => isWorkflow(path));
    const groups = findings(files, languages, today, new Set(raised.releases));
    const ownerFindings = findings(workflows, languages, today, new Set(raised.owner.releases));
    const ended = endedLines(job.declarations, languages, today, new Set(raised.owner.lines));
    if (!groups.length && !ownerFindings.length && !ended.length) {
      this.log('language-check-clear', job, { declarations: job.declarations.length });
      return this.finish(job);
    }
    const batch = { id: crypto.randomUUID(), startedAt: new Date().toISOString() };
    await this.advance(job, {
      step: 'file',
      findings: groups,
      ownerFindings,
      ended,
      filing: groups.length ? 'request' : 'owner',
      request: raised.request,
      ownerRequest: raised.owner.request,
      batch,
      restarts: 0,
    });
  }

  private async file(job: JobRecord): Promise<void> {
    const { repositoryId, fullName } = job;
    const { batch } = job;
    const owned = job.filing === 'owner';
    // A record from before the owner action request never has `filing` set to `owner`, so these are set when it is.
    const groups = owned ? job.ownerFindings as Group[] : job.findings;
    const ended = owned ? job.ended as Ended[] : [];
    const store = this.store();
    // The function may have been turned off, or the repository removed, since `decide`.
    const [settings] = await repositorySettings(this.env, this.installation, [{ id: repositoryId, fullName }], store.budget) as [RepositorySettings];
    const state = settings.functions.language;
    if (state.state !== 'on') return this.finish(job);
    const owner = state.owner;

    const stored = await readBlob<JournalEntry[]>(this.storage, JOURNAL);
    const journal = stored?.value ?? [];
    let saved = stored?.chunks ?? 0;
    const persist = async () => {
      const { values, keys, chunks } = blobWrites(JOURNAL, journal, saved);
      saved = chunks;
      await commit(this.storage, values, keys);
    };
    const { client, halted } = journaledClient({ token: () => this.token(repositoryId), journal, budget: MAX_STEP_CALLS, persist });
    const { title, body, comment } = owned ? ownerText(groups, ended) : requestText(groups);
    const subject: Subject = { title, body, comment, assignee: owner.login };
    const run = {
      marker: `<!-- nibfin-plus:language${owned ? '-owner' : ''} ${batch.id} -->`,
      since: new Date(Date.parse(batch.startedAt) - SINCE_MARGIN_MS).toISOString(),
    };
    const unit = async (): Promise<Filed> => {
      const started = await startFiling({ client, repository: fullName, assignee: owner.login, run, setter: owner, subjects: [subject] });
      if ('failed' in started) return started.failed[0] as Filed;
      const last = owned ? job.ownerRequest as number | null : job.request;
      if (last !== null) await useLastRequest(started.context, title, last);
      return fileSubject(started.context, subject);
    };
    const outcome = await Promise.race([unit().then((filed) => ({ filed })), halted]);
    if ('filed' in outcome) {
      const { decision, number } = outcome.filed;
      if (decision === 'failed') {
        // The journal would answer the same failure again, so the filing starts over, a limited number of times.
        await commit(this.storage, { [JOB]: { ...job, tries: 0, restarts: job.restarts + 1 } }, await this.journalKeys());
        return this.storage.setAlarm(Date.now());
      }
      // Saved first, so that a step run again after recording answers its writes from the journal.
      await persist();
      const releases = groups.flatMap(({ language, releases: found }) => found.map(({ version }) => ({ language, version })));
      const lines = ended.map(({ language, line }) => endedKey(language, line));
      await recordLanguage(this.installation, store, repositoryId, releases, number as number, owned ? 'owner' : 'request', lines);
      this.log(owned ? 'language-owner-filed' : 'language-check-filed', job, { decision, issue: number, groups: groups.length, ended: ended.length });
      // Findings for the Owner are filed next, as a step of their own with a journal of its own; a function
      // turned off meanwhile ends that step, which reads its state first.
      if (!owned && (job.ownerFindings?.length || job.ended?.length)) {
        const next = { id: crypto.randomUUID(), startedAt: new Date().toISOString() };
        await commit(this.storage, { [JOB]: { ...job, filing: 'owner', batch: next, tries: 0, restarts: 0 } }, await this.journalKeys());
        return this.storage.setAlarm(Date.now());
      }
      return this.finish(job);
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

  /** One JSON line of a fixed reason, ids, a step and counts: never a token, a file's content or a path. */
  private log(reason: string, job: JobRecord, fields: Record<string, unknown> = {}): void {
    console.log(JSON.stringify({ reason, installation: this.installation, repository: job.repositoryId, step: job.step, ...fields }));
  }
}
