/*
 * The Durable Object that matches every repository with Language security updates on against new
 * security releases, one object for all installations (Proposal R13.27). Each GitHub event pokes it;
 * when the release data has numbered security releases that no finished match has covered, it walks
 * the installations of the App and their repositories in batches, one step per alarm, and asks each
 * installation's check job to check the repositories whose function is on. A check that failed is
 * recorded here by ids and asked for again at the next poke, with no give-up. The alarm only runs the
 * next step of work an event started: no timer or polling starts one.
 *
 * Keys hold ids and numbers only (R13.10): `matched` (the release sequence a finished match started
 * from), `sweep` (the match in progress and its cursor), `dropped:<installation>:<n>` (a removal that
 * arrived while a step ran, folded into `sweep` by that step or the next), `pending:<installation>:<repository>`
 * (a failed check, with a fresh stamp on every write) and `retry` (a pass over the pending ones).
 */
import { appJwt, githubRequest, installationWideToken, type AppCredentials } from '../github/app.ts';
import { CallFailed } from '../filing/client.ts';
import { commit, MAX_TRIES, type JobStorage } from '../filing/job.ts';
import type { Env, JobNamespace } from '../index.ts';
import { SHARED } from '../releases/check.ts';
import { Budget } from '../settings/budget.ts';
import { userOf } from '../settings/defaults.ts';
import { repositorySettings } from '../settings/index.ts';
import type { Scope } from '../settings/store.ts';
import { wakeLanguageCheck, type CheckRepository } from './wake.ts';

export type LanguageMatchEnv = {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  INSTALLATIONS?: Env['INSTALLATIONS'];
  LANGUAGE_RELEASES?: JobNamespace;
  LANGUAGE_JOB?: JobNamespace;
  UPGRADE_JOB?: JobNamespace;
};

/** What tells the matching of one function from another: the function, the release object's path that gives its sequence, how it wakes a check, and the prefix of its log reasons. */
export type MatchKind = {
  function: 'language' | 'language-upgrade';
  path: string;
  wake: (env: Env, installationId: number, repositories: CheckRepository[]) => Promise<void>;
  prefix: string;
};

const LANGUAGE_KIND: MatchKind = { function: 'language', path: '/sequence', wake: wakeLanguageCheck, prefix: 'matching' };

/** The most installations a retry step wakes, which bounds its object calls. */
const RETRY_BATCH = 40;
/** The most pages of one installation's repositories read in one step. */
const PAGES_PER_STEP = 4;
const PAGE_SIZE = 100;
const NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const MATCHED = 'matched';
const SWEEP = 'sweep';
const RETRY = 'retry';
const pendingKey = (installationId: number, repositoryId: number) => `pending:${installationId}:${repositoryId}`;

type Current = { installationId: number; page: number };

/** The match in progress. `installations` are the ones still to do from the pages read, `done` the finished ones. */
type Sweep = {
  sequence: number;
  page: number;
  installations: number[];
  done: number[];
  current: Current | null;
  /** An installation was removed during the match, so the list is read again from the first page. */
  relist: boolean;
  /** The last page of installations was read. */
  last: boolean;
  tries: number;
};

type Retry = { after: number; tries: number };
type Pending = { at: string; stamp: string };
type Dropped = { installationId: number; scope: Scope };

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** `sweep` after a removal: the installation is out of it, or the repositories' page is read again. */
function applyDrop(sweep: Sweep, { installationId, scope }: Dropped): Sweep {
  const other = (id: number) => id !== installationId;
  if (scope === 'all') {
    return {
      ...sweep,
      installations: sweep.installations.filter(other),
      done: sweep.done.filter(other),
      current: sweep.current?.installationId === installationId ? null : sweep.current,
      relist: true,
    };
  }
  return sweep.current?.installationId === installationId ? { ...sweep, current: { installationId, page: 1 } } : sweep;
}

export class LanguageMatch {
  private readonly storage: JobStorage;
  private readonly env: LanguageMatchEnv;
  /** Whether a step is running now. */
  private busy = false;
  private dropCounter = 0;
  /** The removals that arrived during the running step. */
  private stopping: Dropped[] = [];
  /** The installation and promise of the one wake awaited now. */
  private inflight: { installationId: number; promise: Promise<void> } | null = null;

  private readonly kind: MatchKind;

  constructor(state: { storage: JobStorage }, env: LanguageMatchEnv, kind: MatchKind = LANGUAGE_KIND) {
    this.storage = state.storage;
    this.env = env;
    this.kind = kind;
  }

  /** `/poke`, `/pending` and `/drop`. */
  async fetch(request: Request): Promise<Response> {
    const input = await request.json() as Record<string, unknown>;
    switch (new URL(request.url).pathname) {
      case '/pending':
        return this.pending(input);
      case '/drop':
        return this.drop(input);
      default:
        return this.poke();
    }
  }

  private async poke(): Promise<Response> {
    if (!(await this.storage.get<Sweep>(SWEEP))) {
      await this.clearDropped();
      await this.start();
    }
    if (!(await this.storage.get<Retry>(RETRY)) && (await this.storage.list({ prefix: 'pending:' })).size) {
      await commit(this.storage, { [RETRY]: { after: 0, tries: 0 } satisfies Retry });
    }
    const work = await this.storage.get(SWEEP) ?? await this.storage.get(RETRY);
    if (work && !this.busy && (await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return new Response('accepted', { status: 202 });
  }

  private async clearDropped(): Promise<void> {
    const keys = [...(await this.storage.list({ prefix: 'dropped:' })).keys()];
    if (keys.length) await commit(this.storage, {}, keys);
  }

  /** Starts a match when the release data has numbered releases that no finished match covered. */
  private async start(): Promise<void> {
    try {
      const releases = this.env.LANGUAGE_RELEASES;
      if (!releases) throw new Error('a Durable Object binding is missing');
      const answer = await releases.get(releases.idFromName(SHARED)).fetch(new Request(`https://releases.internal${this.kind.path}`, { method: 'GET' }));
      const { sequence } = await answer.json() as { sequence?: unknown };
      if (!answer.ok || !Number.isSafeInteger(sequence) || (sequence as number) < 0) throw new Error('the sequence is unusable');
      const matched = await this.storage.get<number>(MATCHED) ?? 0;
      if ((sequence as number) > matched && !(await this.storage.get(SWEEP))) {
        const sweep: Sweep = { sequence: sequence as number, page: 1, installations: [], done: [], current: null, relist: false, last: false, tries: 0 };
        await commit(this.storage, { [SWEEP]: sweep });
        this.log('matching-started', { sequence });
      }
    } catch {
      this.log('matching-sequence-unreadable');
    }
  }

  private async pending(input: Record<string, unknown>): Promise<Response> {
    const { installationId, repositories } = input;
    if (!isPositive(installationId) || !Array.isArray(repositories) || !repositories.every(isPositive)) return new Response('bad input', { status: 400 });
    const values: Record<string, unknown> = {};
    for (const id of repositories) values[pendingKey(installationId, id)] = { at: new Date().toISOString(), stamp: crypto.randomUUID() } satisfies Pending;
    await commit(this.storage, values);
    return new Response('accepted', { status: 202 });
  }

  private async drop(input: Record<string, unknown>): Promise<Response> {
    const { installationId, scope } = input;
    if (!isPositive(installationId) || (scope !== 'all' && !(Array.isArray(scope) && scope.every(isPositive)))) return new Response('bad input', { status: 400 });
    const dropped: Dropped = { installationId, scope: scope as Scope };
    const found = await this.storage.list({ prefix: `pending:${installationId}:` });
    const keys = [...found.keys()].filter((key) => scope === 'all' || (scope as number[]).includes(Number(key.split(':')[2])));
    if (keys.length) await commit(this.storage, {}, keys);
    if (this.busy) {
      this.stopping.push(dropped);
      await commit(this.storage, { [`dropped:${installationId}:${Date.now()}-${this.dropCounter++}`]: dropped });
      // A wake already on its way for this installation lands before the answer, so the job's delete after it removes what it queued.
      if (this.inflight?.installationId === installationId) await this.inflight.promise.catch(() => {});
    } else {
      const sweep = await this.storage.get<Sweep>(SWEEP);
      if (sweep) await commit(this.storage, { [SWEEP]: applyDrop(sweep, dropped) });
    }
    return new Response('dropped');
  }

  /**
   * Reads `sweep` and the removal keys, applies `change`, then every removal (those read and those of
   * the running step), and writes the result while deleting the keys it folded. No outgoing call lies
   * between the read and the write. Returns the stored sweep, or undefined when there is none.
   */
  private async settle(change: (sweep: Sweep, drops: Dropped[]) => Sweep): Promise<Sweep | undefined> {
    const sweep = await this.storage.get<Sweep>(SWEEP);
    const found = await this.storage.list({ prefix: 'dropped:' });
    if (!sweep) {
      if (found.size) await commit(this.storage, {}, [...found.keys()]);
      return undefined;
    }
    const drops = [...found.values(), ...this.stopping] as Dropped[];
    let next = change(sweep, drops);
    for (const dropped of drops) next = applyDrop(next, dropped);
    await commit(this.storage, { [SWEEP]: next }, [...found.keys()]);
    return next;
  }

  private gone = (installationId: number) => this.stopping.some((dropped) => dropped.installationId === installationId && dropped.scope === 'all');
  private repositoryDropped = (installationId: number, repositoryId: number) =>
    this.stopping.some((dropped) => dropped.installationId === installationId && (dropped.scope === 'all' || dropped.scope.includes(repositoryId)));

  /** Runs the next step. A failure is thrown again, so that the platform retries the alarm. */
  async alarm(): Promise<void> {
    this.busy = true;
    try {
      const sweep = await this.settle((current) => current);
      const retry = await this.storage.get<Retry>(RETRY);
      let ran = false;
      if (retry) ran = await this.guarded(retry.tries, (tries) => commit(this.storage, { [RETRY]: { ...retry, tries } }), () => this.retryStep(retry));
      else if (sweep) ran = await this.guarded(sweep.tries, async (tries) => void await this.settle((current) => ({ ...current, tries })), () => this.sweepStep());
      if (ran && ((await this.storage.get(RETRY)) || (await this.storage.get(SWEEP)))) await this.storage.setAlarm(Date.now());
    } finally {
      this.busy = false;
      this.stopping = [];
      this.inflight = null;
    }
  }

  /**
   * Counts the try and runs `step`. After `MAX_TRIES` failures the cursor stays, the count starts
   * again and no alarm follows: the next poke resumes it. Returns whether the step ran.
   */
  private async guarded(before: number, save: (tries: number) => Promise<unknown>, step: () => Promise<void>): Promise<boolean> {
    if (before < MAX_TRIES) {
      await save(before + 1);
      try {
        await step();
        return true;
      } catch (error) {
        if (before + 1 < MAX_TRIES) {
          this.log('matching-step-retried');
          throw error;
        }
      }
    }
    await save(0);
    this.log('matching-stalled');
    return false;
  }

  private credentials(): AppCredentials {
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = this.env;
    if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) throw new Error('the App credentials are missing');
    return { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };
  }

  /** Asks the installation's check job to check the repositories; an empty list asks it to try its pending ones again. */
  private wake(installationId: number, repositories: CheckRepository[]): Promise<void> {
    const promise = this.kind.wake(this.env as Env, installationId, repositories);
    this.inflight = { installationId, promise };
    return promise.finally(() => {
      if (this.inflight?.promise === promise) this.inflight = null;
    });
  }

  private async sweepStep(): Promise<void> {
    const sweep = await this.storage.get<Sweep>(SWEEP) as Sweep;
    if (sweep.current || sweep.installations.length) return this.repositoriesStep(sweep);
    if (!sweep.last) return this.installationsStep(sweep);
    if (sweep.relist) {
      await this.settle((current) => ({ ...current, page: 1, relist: false, last: false, tries: 0 }));
      return;
    }
    await commit(this.storage, { [MATCHED]: sweep.sequence }, [SWEEP, ...(await this.storage.list({ prefix: 'dropped:' })).keys()]);
    this.log('matching-finished', { sequence: sweep.sequence, installations: sweep.done.length });
  }

  private async installationsStep(sweep: Sweep): Promise<void> {
    const answer = await githubRequest({
      step: 'installation',
      method: 'GET',
      path: `/app/installations?per_page=${PAGE_SIZE}&page=${sweep.page}`,
      bearer: await appJwt(this.credentials()),
    });
    if (!answer.ok) throw new CallFailed('the installations could not be listed', answer);
    if (!Array.isArray(answer.data)) throw new Error('the installations answer is unusable');
    const items = answer.data as { id?: unknown; suspended_at?: unknown }[];
    const listed = items.filter((item) => item && isPositive(item.id));
    const active = listed.filter((item) => item.suspended_at === null || item.suspended_at === undefined).map((item) => item.id as number);
    const skipped = listed.length - active.length;
    if (skipped) this.log('matching-installation-skipped', { page: sweep.page, count: skipped });
    await this.settle((current) => ({
      ...current,
      installations: [...current.installations, ...active.filter((id) => !current.done.includes(id) && !current.installations.includes(id) && !this.gone(id))],
      page: sweep.page + 1,
      last: items.length < PAGE_SIZE,
      tries: 0,
    }));
    this.log('matching-installations-listed', { page: sweep.page, count: active.length });
  }

  private async repositoriesStep(sweep: Sweep): Promise<void> {
    let current = sweep.current;
    if (!current) {
      const head = sweep.installations[0] as number;
      current = { installationId: head, page: 1 };
      // Committed before any outgoing call, so that a removal can find the installation in work.
      await this.settle((state) => ({ ...state, installations: state.installations.filter((id) => id !== head), current }));
    }
    const { installationId, page: from } = current;
    const token = await installationWideToken(this.credentials(), installationId, { metadata: 'read' });
    if (!token.ok) {
      if (token.status !== 404) throw new CallFailed('GitHub App token could not be minted', token);
      this.log('matching-installation-gone', { installation: installationId });
      await this.settle((state) => this.finishInstallation(state, installationId));
      return;
    }
    let pages = 0;
    let woken = 0;
    let end = false;
    while (pages < PAGES_PER_STEP && !end && !this.gone(installationId)) {
      const answer = await githubRequest({
        step: 'config',
        method: 'GET',
        path: `/installation/repositories?per_page=${PAGE_SIZE}&page=${from + pages}`,
        bearer: token.data,
      });
      if (!answer.ok) throw new CallFailed('the repositories could not be listed', answer);
      const repositories = (answer.data as { repositories?: unknown } | null)?.repositories;
      if (!Array.isArray(repositories)) throw new Error('the repositories answer is unusable');
      pages += 1;
      end = repositories.length < PAGE_SIZE;
      const items = (repositories as { id?: unknown; full_name?: unknown; archived?: unknown; owner?: unknown }[])
        .filter((item) => item && isPositive(item.id) && typeof item.full_name === 'string' && NAME.test(item.full_name) && item.archived !== true)
        .map((item) => ({ id: item.id as number, fullName: item.full_name as string, account: userOf(item.owner) }))
        .filter(({ id }) => !this.repositoryDropped(installationId, id));
      if (!items.length) continue;
      const settings = await repositorySettings(this.env as Env, installationId, items, new Budget(0, 1));
      const kept = settings.filter(({ functions }) => functions[this.kind.function].state === 'on')
        .map(({ id, fullName }) => ({ id, fullName, account: items.find((item) => item.id === id)?.account ?? null }))
        .filter(({ id }) => !this.repositoryDropped(installationId, id));
      if (!kept.length) continue;
      await this.wake(installationId, kept);
      woken += kept.length;
    }
    await this.settle((state, drops) => {
      const moved = drops.some((dropped) => dropped.installationId === installationId && dropped.scope !== 'all');
      // A removal of repositories during the step: the installation is read again from the first page.
      if (moved || state.current?.installationId !== installationId || state.current.page !== from) return { ...state, tries: 0 };
      if (end) return this.finishInstallation(state, installationId);
      return { ...state, current: { installationId, page: from + pages }, tries: 0 };
    });
    this.log('matching-repositories-checked', { installation: installationId, page: from, pages, woken });
  }

  private finishInstallation(state: Sweep, installationId: number): Sweep {
    return { ...state, done: [...state.done, installationId], installations: state.installations.filter((id) => id !== installationId), current: null, tries: 0 };
  }

  /** Wakes the installations that have failed checks, in batches, and deletes the entries read when the wake succeeded and nothing wrote them again. */
  private async retryStep(retry: Retry): Promise<void> {
    const found = await this.storage.list({ prefix: 'pending:' }) as Map<string, Pending>;
    const byInstallation = new Map<number, Map<string, string>>();
    for (const [key, value] of found) {
      const id = Number(key.split(':')[1]);
      if (id <= retry.after) continue;
      byInstallation.set(id, (byInstallation.get(id) ?? new Map()).set(key, value.stamp));
    }
    const ids = [...byInstallation.keys()].sort((a, b) => a - b);
    const taken = ids.filter((id) => !this.gone(id)).slice(0, RETRY_BATCH);
    let deleted = 0;
    let kept = 0;
    for (const id of taken) {
      // A removal during the pass takes the installation out of it.
      if (this.gone(id)) continue;
      try {
        await this.wake(id, []);
      } catch {
        this.log('matching-retry-failed', { installation: id });
        continue;
      }
      const read = byInstallation.get(id) as Map<string, string>;
      const now = await this.storage.list({ prefix: `pending:${id}:` }) as Map<string, Pending>;
      const same = [...read].filter(([key, stamp]) => now.get(key)?.stamp === stamp).map(([key]) => key);
      kept += now.size - same.length;
      deleted += same.length;
      if (same.length) await commit(this.storage, {}, same);
    }
    const last = taken[taken.length - 1];
    const more = ids.length > taken.length && last !== undefined;
    if (more) await commit(this.storage, { [RETRY]: { after: last, tries: 0 } satisfies Retry });
    else await commit(this.storage, {}, [RETRY]);
    this.log('matching-retried', { installations: taken.length, deleted, kept });
  }

  /** One JSON line of a fixed reason, ids and counts: never a token, a repository name or a body. */
  private log(reason: string, fields: Record<string, unknown> = {}): void {
    console.log(JSON.stringify({ reason: reason.replace(/^matching/, this.kind.prefix), ...fields }));
  }
}
