/*
 * The durable job that checks one installation's repositories for Language security updates
 * (Proposal R13.24 to R13.26), one object for each installation, one repository at a time. A wake
 * puts the repositories in a queue. The job then advances one persisted step per alarm: `prepare`
 * checks that the function is on and its owner is still admin, and reads the default branch's tree,
 * `read` reads the version files a few at a time, `decide` compares the declarations with the
 * shared release data, and `file` writes the request through a journaled client. Findings that only
 * the Owner can act on (versions set in workflow files, version lines whose support has ended, and Go or Python lines that only another line fixes)
 * go in a second request, filed by a second `file` step after the automatic request's. A step that fails
 * runs again, at most `MAX_TRIES` times; then the repository's check is kept pending and reported to
 * the shared matching object (`match.ts`), which asks for it again at the next GitHub event. The
 * alarm only runs the next step of work already received: no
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
import type { Owner } from '../settings/defaults.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { ownerStillAdmin } from '../settings/mapping.ts';
import { languageRaised, recordLanguage, setPause, type ObjectNamespace, type Store } from '../settings/store.ts';
import type { UpgradeFinding } from '../upgrades/decide.ts';
import { advisoryGroups, unfixedLines, type Unfixed } from './advisories.ts';
import { byLanguageVersion, findings, type Group } from './affected.ts';
import { globalJsonDeclaration } from './globaljson.ts';
import { declaration, isWorkflow, versionFiles, type Declaration, type VersionFile } from './declarations.ts';
import { endedKey, endedLines, type Ended } from './ended.ts';
import { ownerText } from './owner-text.ts';
import { dropMatching, reportPending } from './progress.ts';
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
  LANGUAGE_MATCH?: JobNamespace;
  UPGRADE_MATCH?: JobNamespace;
};

/** The permissions of the job's tokens, which are limited to one repository. */
const PERMISSIONS = { contents: 'read', issues: 'write' } as const;
/** The most files read in one step, which bounds its GitHub calls. */
const FILES_PER_STEP = 6;
/** How long before the batch started the reads of its own writes reach, for clock differences. */
const SINCE_MARGIN_MS = 60_000;
const NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A repository waiting for its check. `wakes` counts the asks, so that one made during a check is not lost. */
/** `account` is the repository's owner when a person, from the wake; an entry from before it reads as null. */
export type Entry = { fullName: string; wakes: number; queuedAt: string; account?: Owner | null; pending?: true; unreported?: true };

export type Step = 'prepare' | 'read' | 'decide' | 'file';

export type JobRecord = {
  repositoryId: number;
  fullName: string;
  /** The repository's owner when a person, copied from the entry; a record from before it reads as null. */
  account?: Owner | null;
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
  /** The version lines of Go and Python that only another line fixes; a record from before them reads as none. */
  unfixed?: Unfixed[];
  /** Which request the `file` step writes; a record from before the owner action request reads as `request`. */
  filing?: 'request' | 'owner';
  /** The number of the request last written, and of the owner action request last written. */
  request: number | null;
  ownerRequest?: number | null;
  batch: { id: string; startedAt: string };
  /** The findings of a Language version upgrades check, and how many of them are filed. */
  upgrades?: UpgradeFinding[];
  filed?: number;
};

export const JOB = 'job';
export const JOURNAL = 'journal';
const INSTALLATION = 'installation';
const queueKey = (repositoryId: number) => `queue:${repositoryId}`;

type WakeInput = { installationId: number; repositories: { id: number; fullName: string; account?: unknown }[] };
type DropInput = { repositories: number[] | 'all'; installationId?: number };

/** The account of a wake when it is a person with a positive id and a login, else null. */
function validAccount(value: unknown): Owner | null {
  const { id, login } = (value ?? {}) as { id?: unknown; login?: unknown };
  return isPositive(id) && typeof login === 'string' && login !== '' ? { id, login } : null;
}

export const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The text of a Base64 blob. */
export function decode(content: string): string {
  const binary = atob(content.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

export class LanguageJob {
  protected readonly storage: LanguageJobStorage;
  protected readonly env: LanguageJobEnv;
  /** The function this job checks, the prefix of its log reasons and the matching object it reports to. */
  protected readonly functionName: 'language' | 'language-upgrade' = 'language';
  protected readonly prefix: string = 'language';
  /** Whether a step is running now. */
  protected busy = false;
  protected installation = 0;
  /** The scopes of the drops under way: no check of them is reported or marked pending meanwhile. */
  protected dropping: (number[] | 'all')[] = [];
  /** The report of failed checks under way. */
  protected reporting: Promise<void> | null = null;

  constructor(state: { storage: LanguageJobStorage }, env: LanguageJobEnv) {
    this.storage = state.storage;
    this.env = env;
  }

  protected matchBinding(): JobNamespace | undefined {
    return this.env.LANGUAGE_MATCH;
  }

  /** `/wake` asks for checks, `/drop` deletes them. */
  async fetch(request: Request): Promise<Response> {
    const input = await request.json();
    if (new URL(request.url).pathname === '/drop') return this.drop(input as DropInput);
    return this.wake(input as WakeInput);
  }

  protected async wake({ installationId, repositories }: WakeInput): Promise<Response> {
    if (!isPositive(installationId) || !Array.isArray(repositories)) return new Response('bad input', { status: 400 });
    const values: Record<string, unknown> = {};
    const queued = await this.queue();
    // Every pending check is tried again by any wake of this installation.
    for (const [id, entry] of queued) {
      if (entry.pending) values[queueKey(id)] = { fullName: entry.fullName, wakes: entry.wakes, queuedAt: entry.queuedAt, account: entry.account };
    }
    for (const { id, fullName, ...rest } of repositories) {
      if (!isPositive(id) || typeof fullName !== 'string' || !NAME.test(fullName)) continue;
      const known = queued.get(id);
      const account = 'account' in rest ? validAccount(rest.account) : known?.account;
      values[queueKey(id)] = {
        fullName,
        wakes: (known?.wakes ?? 0) + 1,
        queuedAt: known?.queuedAt ?? new Date().toISOString(),
        account,
      } satisfies Entry;
    }
    // A wake that queues nothing, such as a retry with nothing pending, leaves no record behind.
    if (!Object.keys(values).length) return new Response('accepted', { status: 202 });
    values[INSTALLATION] = installationId;
    await commit(this.storage, values);
    if (!this.busy && (await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return new Response('accepted', { status: 202 });
  }

  /**
   * Takes the scope out of the matching object first, then deletes. A report of a failed check that
   * is in flight is awaited, and none starts for the scope, so the matching object holds nothing of it
   * afterwards. A failure answers 500 and deletes nothing more, so that the removal is delivered again.
   */
  protected async drop({ repositories, installationId }: DropInput): Promise<Response> {
    this.dropping.push(repositories);
    let answer: Response;
    try {
      await this.reporting?.catch(() => {});
      const known = installationId ?? await this.storage.get<number>(INSTALLATION);
      if (isPositive(known)) await dropMatching(this.matchBinding(), known, repositories);
      if (repositories === 'all') {
        await this.storage.deleteAll();
      } else {
        const job = await this.storage.get<JobRecord>(JOB);
        const keys = repositories.map(queueKey);
        if (job && repositories.includes(job.repositoryId)) keys.push(JOB, ...await this.journalKeys());
        await commit(this.storage, {}, keys);
      }
      answer = new Response('dropped');
    } catch {
      answer = new Response('the drop failed', { status: 500 });
    }
    this.dropping.splice(this.dropping.indexOf(repositories), 1);
    return answer;
  }

  protected isDropping(repositoryId: number): boolean {
    return this.dropping.some((scope) => scope === 'all' || scope.includes(repositoryId));
  }

  /** Reports the checks that are pending and not yet reported, once at a time. Throws when the matching object fails. */
  protected report(): Promise<void> {
    if (this.reporting) return this.reporting;
    if (this.dropping.includes('all')) return Promise.resolve();
    const run = this.sendReport().finally(() => {
      if (this.reporting === run) this.reporting = null;
    });
    this.reporting = run;
    return run;
  }

  protected async sendReport(): Promise<void> {
    const waiting = (queued: Map<number, Entry>) => [...queued].filter(([id, entry]) => entry.pending && entry.unreported && !this.isDropping(id));
    const ids = waiting(await this.queue()).map(([id]) => id);
    if (!ids.length) return;
    try {
      await reportPending(this.matchBinding(), this.installation, ids);
    } catch (error) {
      console.log(JSON.stringify({ reason: `${this.prefix}-pending-unreported`, installation: this.installation, repositories: ids.length }));
      throw error;
    }
    const values: Record<string, unknown> = {};
    for (const [id, { fullName, wakes, queuedAt, account }] of waiting(await this.queue())) {
      if (ids.includes(id)) values[queueKey(id)] = { fullName, wakes, queuedAt, account, pending: true } satisfies Entry;
    }
    await commit(this.storage, values);
  }

  /** The queued repositories by id. */
  protected async queue(): Promise<Map<number, Entry>> {
    const found = await this.storage.list({ prefix: 'queue:' });
    return new Map([...found].map(([key, entry]) => [Number(key.slice('queue:'.length)), entry as Entry]));
  }

  /** Starts the check of the oldest repository that is not pending, when there is one. */
  protected async begin(): Promise<JobRecord | null> {
    const waiting = [...await this.queue()].filter(([, entry]) => !entry.pending)
      .sort(([a, x], [b, y]) => x.queuedAt.localeCompare(y.queuedAt) || a - b);
    const head = waiting[0];
    if (!head) return null;
    const job = this.fresh(head[0], head[1]);
    await commit(this.storage, { [JOB]: job });
    return job;
  }

  protected fresh(repositoryId: number, { fullName, wakes, account }: Entry): JobRecord {
    return {
      repositoryId,
      fullName,
      account: account ?? null,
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
    // A report that failed is sent again before anything else runs.
    await this.report();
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
      this.log(`${this.prefix}-check-retried`, job);
      throw error;
    } finally {
      this.busy = false;
    }
  }

  protected run(job: JobRecord): Promise<void> {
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

  protected credentials(): AppCredentials {
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = this.env;
    if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) throw new Error('the App credentials are missing');
    return { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };
  }

  /** The installation object, for the calls of one step. */
  protected store(): Store {
    if (!this.env.INSTALLATIONS) throw new Error('a Durable Object binding is missing');
    return { objects: this.env.INSTALLATIONS, budget: new Budget(0, 3) };
  }

  protected async token(repositoryId: number): Promise<string> {
    const issued = await installationTokenFor(this.credentials(), this.installation, [repositoryId], { ...PERMISSIONS });
    if (!issued.ok) throw new CallFailed('GitHub App token could not be minted', issued);
    return issued.data;
  }

  protected async read1<T>(token: string, path: string): Promise<T> {
    const answer = await githubRequest({ step: 'config', method: 'GET', path, bearer: token });
    if (!answer.ok) throw new CallFailed('a GitHub read failed', answer);
    return answer.data as T;
  }

  protected async journalKeys(): Promise<string[]> {
    return [...(await this.storage.list({ prefix: `${JOURNAL}:` })).keys()];
  }

  /** Persists the next step and sets the alarm that runs it. */
  protected async advance(job: JobRecord, next: Partial<JobRecord>): Promise<void> {
    await commit(this.storage, { [JOB]: { ...job, ...next, tries: 0 } });
    await this.storage.setAlarm(Date.now());
  }

  /** Ends the check. When the repository was woken during it, it starts again; otherwise its entry goes. */
  protected async finish(job: JobRecord): Promise<void> {
    const entry = (await this.queue()).get(job.repositoryId);
    if (entry && entry.wakes !== job.wakes) {
      await commit(this.storage, { [JOB]: this.fresh(job.repositoryId, entry) }, await this.journalKeys());
    } else {
      await commit(this.storage, {}, [queueKey(job.repositoryId), JOB, ...await this.journalKeys()]);
    }
    await this.more();
  }

  /** Sets the alarm when a check is left to run. */
  protected async more(): Promise<void> {
    const left = await this.storage.get<JobRecord>(JOB) ?? [...await this.queue()].find(([, entry]) => !entry.pending);
    if (left) await this.storage.setAlarm(Date.now());
  }

  /** Keeps the repository's check pending, and goes on with the others. */
  protected async giveUp(job: JobRecord): Promise<void> {
    this.log(`${this.prefix}-check-pending`, job);
    const entry = (await this.queue()).get(job.repositoryId);
    // A wake since the check started asks for a fresh one, not a pending one.
    // Not while a removal of the repository is under way: it must not come back as pending.
    const mark = entry?.wakes === job.wakes && !this.isDropping(job.repositoryId);
    const values = mark ? { [queueKey(job.repositoryId)]: { ...entry, pending: true, unreported: true } } : {};
    await commit(this.storage, values, [JOB, ...await this.journalKeys()]);
    await this.more();
    if (mark) await this.report();
  }

  protected async prepare(job: JobRecord): Promise<void> {
    const { repositoryId, fullName } = job;
    const store = this.store();
    const [settings] = await repositorySettings(this.env, this.installation, [{ id: repositoryId, fullName }], store.budget, job.account ?? null) as [RepositorySettings];
    const state = settings.functions[this.functionName];
    if (state.state !== 'on') return this.finish(job);

    const token = await this.token(repositoryId);
    const repository = { installationId: this.installation, repositoryId, fullName };
    const admin = await ownerStillAdmin(this.credentials(), repository, state.owner, token);
    if (!admin.ok) {
      if (admin.reason !== 'inactive') throw new CallFailed('the owner\'s permission could not be read', admin);
      this.log(`${this.prefix}-setting-inactive`, job);
      await setPause(this.installation, store, this.functionName, repositoryId, state.owner.id);
      return this.finish(job);
    }
    if (state.paused) await setPause(this.installation, store, this.functionName, repositoryId, null);

    const { default_branch: branch } = await this.read1<{ default_branch?: unknown }>(token, `/repos/${fullName}`);
    if (typeof branch !== 'string' || !branch || branch.length > 255) throw new Error('the default branch is unusable');
    const tree = await this.read1<{ tree?: unknown; truncated?: unknown }>(
      token,
      `/repos/${fullName}/git/trees/${branch.split('/').map(encodeURIComponent).join('/')}?recursive=1`,
    );
    if (!Array.isArray(tree.tree)) throw new Error('the tree answer is unusable');
    if (tree.truncated === true) this.log(`${this.prefix}-tree-truncated`, job);
    const { files, capped } = this.files(tree.tree);
    if (capped) this.log(`${this.prefix}-files-capped`, job, { files: files.length });
    await this.advance(job, { step: 'read', files, at: 0, declarations: [] });
  }

  protected async read(job: JobRecord): Promise<void> {
    const { files, at } = job;
    const slice = files.slice(at, at + FILES_PER_STEP);
    const declarations = [...job.declarations];
    if (slice.length) {
      const token = await this.token(job.repositoryId);
      for (const file of slice) {
        const blob = await this.read1<{ content?: unknown; encoding?: unknown }>(token, `/repos/${job.fullName}/git/blobs/${file.sha}`);
        if (blob.encoding !== 'base64' || typeof blob.content !== 'string') continue;
        const text = decode(blob.content);
        declarations.push(...this.parse(file, text));
      }
    }
    const next = at + slice.length;
    await this.advance(job, { step: next < files.length ? 'read' : 'decide', at: next, declarations });
  }

  /** The version files of a tree; the hook an upgrade check replaces. */
  protected files(tree: unknown[]): { files: VersionFile[]; capped: boolean } {
    return versionFiles(tree);
  }

  /** The declarations one file gives. */
  protected parse(file: VersionFile, text: string): Declaration[] {
    // A workflow file has no language of its own: each set-up input names one.
    if (file.kind === 'container') return imageDeclarations(file.path, text);
    if (file.kind === 'go.mod') return goModDeclarations(file.path, text);
    if (file.language === null) return workflowDeclarations(file.path, text);
    const declared = file.language === 'dotnet' ? globalJsonDeclaration(file.path, text) : declaration(file.language, file.path, text);
    return declared ? [declared] : [];
  }

  /** The stored release data of the languages. */
  protected async releaseData(): Promise<LanguageData[]> {
    const releases = this.env.LANGUAGE_RELEASES;
    if (!releases) throw new Error('a Durable Object binding is missing');
    const answer = await releases.get(releases.idFromName(SHARED)).fetch(new Request('https://releases.internal/data'));
    if (!answer.ok) throw new Error('the release data could not be read');
    const { languages } = await answer.json() as { languages?: unknown };
    if (!Array.isArray(languages)) throw new Error('the release data is unusable');
    return languages as LanguageData[];
  }

  protected async decide(job: JobRecord): Promise<void> {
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
    const found = (declarations: Declaration[], keys: string[]) => [
      ...findings(declarations, languages, today, new Set(keys)),
      ...advisoryGroups(declarations, languages, today, new Set(keys)),
    ].sort(byLanguageVersion);
    const groups = found(files, raised.releases);
    const ownerFindings = found(workflows, raised.owner.releases);
    const ended = endedLines(job.declarations, languages, today, new Set(raised.owner.lines));
    const unfixed = unfixedLines(job.declarations, languages, today, new Set([...raised.owner.lines, ...ended.map(({ language, line }) => endedKey(language, line))]));
    if (!groups.length && !ownerFindings.length && !ended.length && !unfixed.length) {
      this.log('language-check-clear', job, { declarations: job.declarations.length });
      return this.finish(job);
    }
    const batch = { id: crypto.randomUUID(), startedAt: new Date().toISOString() };
    await this.advance(job, {
      step: 'file',
      findings: groups,
      ownerFindings,
      ended,
      unfixed,
      filing: groups.length ? 'request' : 'owner',
      request: raised.request,
      ownerRequest: raised.owner.request,
      batch,
      restarts: 0,
    });
  }

  protected async file(job: JobRecord): Promise<void> {
    const { repositoryId, fullName } = job;
    const { batch } = job;
    const owned = job.filing === 'owner';
    // A record from before the owner action request never has `filing` set to `owner`, so these are set when it is.
    const groups = owned ? job.ownerFindings as Group[] : job.findings;
    const ended = owned ? job.ended as Ended[] : [];
    const unfixed = owned ? job.unfixed ?? [] : [];
    const store = this.store();
    // The function may have been turned off, or the repository removed, since `decide`.
    const [settings] = await repositorySettings(this.env, this.installation, [{ id: repositoryId, fullName }], store.budget, job.account ?? null) as [RepositorySettings];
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
    const { title, body, comment } = owned ? ownerText(groups, ended, unfixed) : requestText(groups);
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
      const lines = [...ended, ...unfixed].map(({ language, line }) => endedKey(language, line));
      await recordLanguage(this.installation, store, repositoryId, releases, number as number, owned ? 'owner' : 'request', lines, job.account ?? null);
      this.log(owned ? 'language-owner-filed' : 'language-check-filed', job, { decision, issue: number, groups: groups.length, ended: ended.length, unfixed: unfixed.length });
      // Findings for the Owner are filed next, as a step of their own with a journal of its own; a function
      // turned off meanwhile ends that step, which reads its state first.
      if (!owned && (job.ownerFindings?.length || job.ended?.length || job.unfixed?.length)) {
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
  protected log(reason: string, job: JobRecord, fields: Record<string, unknown> = {}): void {
    console.log(JSON.stringify({ reason, installation: this.installation, repository: job.repositoryId, step: job.step, ...fields }));
  }
}
