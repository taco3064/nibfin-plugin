/*
 * The records of the one-time read of a repository's open alerts (Proposal R13.28, R13.29, R13.10)
 * that one installation's object keeps: one for each alert function and repository, as
 * `alert-scan:<function>:<repositoryId>`. A missing record means the read is due. A record is
 * deleted when the function is turned off and when the repository or installation is removed.
 */
import type { Alert } from '../alerts/types.ts';
import type { AlertFunction, Owner } from './defaults.ts';
import { batches, type AlertRecord, type AlertScope, type ObjectStorage } from './store.ts';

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

export const scanKey = (name: AlertFunction, repositoryId: number) => `alert-scan:${name}:${repositoryId}`;
const alertPrefix = ({ function: name, repositoryId }: AlertScope) => `alert:${name}:${repositoryId}:`;

const tried = ({ triedAt }: { triedAt: string }) => Date.now() - Date.parse(triedAt) >= RETRY_MS;

export class AlertScans {
  private readonly storage: ObjectStorage;

  constructor(storage: ObjectStorage) {
    this.storage = storage;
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

  /** The keys of the records of the repositories `covers` names. */
  async keys(covers: (repositoryId: number) => boolean): Promise<string[]> {
    return [...(await this.storage.list({ prefix: 'alert-scan:' })).keys()].filter((key) => covers(Number(key.split(':')[2])));
  }
}
