/*
 * The records of the one-time read of a repository's open alerts (Proposal R13.28, R13.29, R13.10)
 * that one installation's object keeps: one for each alert function and repository, as
 * `alert-scan:<function>:<repositoryId>`. A missing record means the read is due. A record is
 * deleted when the function is turned off and when the repository or installation is removed.
 */
import type { Alert } from '../alerts/types.ts';
import type { AlertFunction, Owner } from './defaults.ts';
import type { JobNamespace } from '../index.ts';
import { ALERT_FUNCTIONS } from './defaults.ts';
import { batches, repositoryKey, type AlertRecord, type AlertScope, type AlertSection, type ObjectStorage, type RepositoryEntry, type ScanRepository } from './store.ts';

/** How long a read that was tried waits before it is due again. */
export const RETRY_MS = 3_600_000;

/**
 * - `start`: the function started to apply, so the read is due now, without the hour. `woken` is
 *   set once the installation object's alarm has woken the repository's job.
 * - `pending`: a read claimed with `stamp` at `triedAt`; due again an hour later. `created` is
 *   set when no record existed before the claim.
 * - `filing`: the read finished and its alerts wait to be filed.
 * - `done`: nothing is left to read or file.
 */
export type Scan =
  | { state: 'start'; installationId: number; fullName?: string; account?: Owner | null; woken?: true }
  | { state: 'pending'; stamp: string; triedAt: string; created?: true }
  | { state: 'filing'; stamp: string; triedAt: string }
  | { state: 'done' };

/** What the job gets when it claims a read. */
export type Claimed = { owner: Owner; paused: boolean; fullName: string | null; created: boolean };

/** The most jobs one alarm wakes, one subrequest each. */
const MAX_WAKES = 40;

/** What the records need of the installation object: whether and for whom a function is on there. */
export type ScanHost = {
  state(scope: AlertScope): Promise<{ entry: RepositoryEntry | undefined; owner: Owner | null; paused: boolean }>;
  jobs: JobNamespace | undefined;
};

export const scanKey = (name: AlertFunction, repositoryId: number) => `alert-scan:${name}:${repositoryId}`;
const alertPrefix = ({ function: name, repositoryId }: AlertScope) => `alert:${name}:${repositoryId}:`;

const tried = ({ triedAt }: { triedAt: string }) => Date.now() - Date.parse(triedAt) >= RETRY_MS;

export class AlertScans {
  private readonly storage: ObjectStorage;

  private readonly host: ScanHost;

  constructor(storage: ObjectStorage, host: ScanHost) {
    this.storage = storage;
    this.host = host;
  }

  async get(scope: AlertScope): Promise<Scan | undefined> {
    const key = scanKey(scope.function, scope.repositoryId);
    return (await this.storage.get<Scan>([key])).get(key);
  }

  async put(writes: Record<string, Scan>): Promise<void> {
    await Promise.all(batches(Object.entries(writes)).map((batch) => this.storage.put(Object.fromEntries(batch))));
  }

  async write(scope: AlertScope, scan: Scan): Promise<void> {
    await this.storage.put({ [scanKey(scope.function, scope.repositoryId)]: scan });
  }

  /** Whether a waiting alert came from a read. */
  private async readWaiting(scope: AlertScope): Promise<boolean> {
    const records = await this.storage.list<AlertRecord>({ prefix: alertPrefix(scope) });
    return [...records.values()].some((record) => record.state === 'waiting' && record.origin === 'read');
  }

  /** Whether the read is due now; the caller has checked that the function is on. */
  async due(scope: AlertScope, scan?: Scan): Promise<boolean> {
    const found = scan ?? await this.get(scope);
    if (!found || found.state === 'start') return true;
    if (found.state === 'pending') return tried(found);
    if (found.state === 'done') return false;
    return tried(found) && await this.readWaiting(scope);
  }

  /**
   * Starts the read with `stamp`, when it is due or already claimed with the same `stamp`: a step
   * run again is not refused by its own claim.
   */
  async claim(scope: AlertScope, stamp: string): Promise<{ created: boolean } | null> {
    const scan = await this.get(scope);
    if (scan?.state === 'pending' && scan.stamp === stamp) return { created: scan.created === true };
    if (!await this.due(scope, scan)) return null;
    const created = scan === undefined;
    await this.write(scope, { state: 'pending', stamp, triedAt: new Date().toISOString(), ...(created ? { created: true } : {}) });
    return { created };
  }

  /** Deletes the record while it is the one claimed with `stamp`. */
  async release(scope: AlertScope, stamp: string): Promise<null> {
    const scan = await this.get(scope);
    if (scan?.state === 'pending' && scan.stamp === stamp) await this.storage.delete([scanKey(scope.function, scope.repositoryId)]);
    return null;
  }

  /**
   * Stores the alerts of a page that have no record yet, whatever commit they are on, and, with
   * `last`, ends the read. Writes nothing unless the read still holds `stamp`.
   */
  async raise(scope: AlertScope, stamp: string, alerts: Alert[], last: boolean): Promise<'stale' | 'raised'> {
    const scan = await this.get(scope);
    if (scan?.state !== 'pending' || scan.stamp !== stamp) return 'stale';
    const prefix = alertPrefix(scope);
    const known = new Set<number>();
    for (const batch of batches(alerts.map(({ number }) => `${prefix}${number}`))) {
      for (const key of (await this.storage.get<AlertRecord>(batch)).keys()) known.add(Number(key.slice(prefix.length)));
    }
    const storedAt = new Date().toISOString();
    const writes = Object.fromEntries(alerts
      .filter(({ number }) => !known.has(number))
      .map((alert): [string, AlertRecord] => [`${prefix}${alert.number}`, {
        state: 'waiting',
        version: alert.commit ?? 'none',
        alert,
        storedAt,
        origin: 'read',
      }]));
    await Promise.all(batches(Object.entries(writes)).map((batch) => this.storage.put(Object.fromEntries(batch))));
    if (last) {
      const next: Scan = await this.readWaiting(scope)
        ? { state: 'filing', stamp, triedAt: new Date().toISOString() }
        : { state: 'done' };
      await this.write(scope, next);
    }
    return 'raised';
  }

  /** Marks a finished read done once none of its alerts waits. */
  async settled(scope: AlertScope): Promise<void> {
    const scan = await this.get(scope);
    if (scan?.state === 'filing' && !await this.readWaiting(scope)) await this.write(scope, { state: 'done' });
  }

  /** Records that the read of an alert function is due now, and sets the alarm that wakes its job. */
  async start(installationId: number, name: AlertFunction, repositoryId: number, fullName?: string): Promise<void> {
    await this.write({ function: name, repositoryId }, { state: 'start', installationId, ...(fullName ? { fullName } : {}) });
    await this.storage.setAlarm(Date.now());
  }

  /** Makes the read pending under a new stamp, which stops a read that runs, where a record exists that is not done. */
  async restamp(scope: AlertScope): Promise<void> {
    const scan = await this.get(scope);
    if (scan && scan.state !== 'done') await this.write(scope, { state: 'pending', stamp: crypto.randomUUID(), triedAt: new Date().toISOString() });
  }

  /**
   * What a pause of an alert function means for its read: a new pause stops a read that runs, and
   * ending a pause that existed is a start, except for the read that ends its own pause, which
   * passes its `stamp`.
   */
  async pause(installationId: number, scope: AlertScope, ownerId: number | null, had: boolean, stamp?: string): Promise<void> {
    if (ownerId !== null) return this.restamp(scope);
    const scan = await this.get(scope);
    if (!had || (scan?.state === 'pending' && stamp === scan.stamp)) return;
    const entry = (await this.storage.get<RepositoryEntry>([repositoryKey(scope.repositoryId)])).get(repositoryKey(scope.repositoryId));
    await this.start(installationId, scope.function, scope.repositoryId, entry?.fullName);
  }

  /** Which alert functions have a read due for the repository, for the event that pokes it. */
  async dueAll(repositoryId: number, account?: Owner | null) {
    const due: AlertFunction[] = [];
    let fullName: string | null = null;
    for (const name of ALERT_FUNCTIONS) {
      const scope = { function: name, repositoryId, account };
      const { entry, owner } = await this.host.state(scope);
      fullName = entry?.fullName ?? fullName;
      if (owner && await this.due(scope)) due.push(name);
    }
    return { due, fullName };
  }

  /** Claims the read, unless the function is not on or the read is not due. */
  async claimRead(scope: AlertScope, stamp: string): Promise<Claimed | 'not-due'> {
    const { entry, owner, paused } = await this.host.state(scope);
    if (!owner) return 'not-due';
    const claimed = await this.claim(scope, stamp);
    return claimed ? { owner, paused, fullName: entry?.fullName ?? null, created: claimed.created } : 'not-due';
  }

  /** Stores the alerts of a page of the read, only while the function is on and the read holds its stamp. */
  async raiseRead(scope: AlertScope, stamp: string, alerts: Alert[], last: boolean): Promise<'stale' | 'raised'> {
    if (!(await this.host.state(scope)).owner) return 'stale';
    return this.raise(scope, stamp, alerts, last);
  }

  /**
   * Makes the read due now for the named repositories, for the alert functions that are not saved
   * off. With `others`, the reads of the installation's other repositories that were tried before are
   * deleted, so that each is due at its next event.
   */
  async startAll(installationId: number, repositories: ScanRepository[], others: boolean): Promise<null> {
    const found = new Map<string, RepositoryEntry>();
    for (const batch of batches(repositories.map(({ id }) => repositoryKey(id)))) {
      for (const [key, entry] of await this.storage.get<RepositoryEntry>(batch)) found.set(key, entry);
    }
    const writes: Record<string, Scan> = {};
    for (const { id, fullName, account } of repositories) {
      for (const name of ALERT_FUNCTIONS) {
        if ((found.get(repositoryKey(id))?.sections[name] as AlertSection | undefined)?.off) continue;
        writes[scanKey(name, id)] = { state: 'start', installationId, fullName, ...(account ? { account } : {}) };
      }
    }
    if (others) {
      const named = new Set(repositories.map(({ id }) => id));
      const stored = await this.storage.list<Scan>({ prefix: 'alert-scan:' });
      const tried = [...stored].filter(([key, scan]) => scan.state === 'pending' && !named.has(Number(key.split(':')[2]))).map(([key]) => key);
      await Promise.all(batches(tried).map((batch) => this.storage.delete(batch)));
    }
    if (Object.keys(writes).length) {
      await this.put(writes);
      await this.storage.setAlarm(Date.now());
    }
    return null;
  }

  /** Wakes the job of each repository whose function started to apply, and marks those woken. */
  async alarm(): Promise<void> {
    const { jobs } = this.host;
    if (!jobs) return;
    const starts = [...await this.storage.list<Scan>({ prefix: 'alert-scan:' })]
      .filter((entry): entry is [string, Extract<Scan, { state: 'start' }>] => entry[1].state === 'start' && !entry[1].woken);
    const batch = starts.slice(0, MAX_WAKES);
    const results = await Promise.allSettled(batch.map(async ([key, scan]) => {
      const [, name, repositoryId] = key.split(':');
      const input = { function: name, installationId: scan.installationId, repositoryId: Number(repositoryId), fullName: scan.fullName, account: scan.account };
      const answer = await jobs.get(jobs.idFromName(`${name}#${scan.installationId}#${repositoryId}`))
        .fetch(new Request('https://alert-job/', { method: 'POST', body: JSON.stringify(input) }));
      if (!answer.ok) throw new Error('the alert job failed');
    }));
    const woken = batch.filter((_, at) => results[at]?.status === 'fulfilled');
    // The records may have changed while the jobs were woken: only an unchanged one is marked.
    const now = new Map<string, Scan>();
    for (const keys of batches(woken.map(([key]) => key))) {
      for (const [key, scan] of await this.storage.get<Scan>(keys)) now.set(key, scan);
    }
    const marks = Object.fromEntries(woken
      .filter(([key, scan]) => JSON.stringify(now.get(key)) === JSON.stringify(scan))
      .map(([key, scan]): [string, Scan] => [key, { ...scan, woken: true }]));
    if (Object.keys(marks).length) await this.put(marks);
    if (starts.length > batch.length) await this.storage.setAlarm(Date.now());
    if (woken.length < batch.length) throw new Error('an alert job could not be woken');
  }
}
