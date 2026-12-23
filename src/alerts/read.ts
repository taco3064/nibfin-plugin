/*
 * The read step of the alert job: one-time read of the alerts that are open when a function starts
 * to apply to a repository, stored as waiting alerts of the same job. It runs in as many alarms as
 * the pages need. Every write after the claim carries the stamp of the claim, so a read that is
 * overtaken by a turn-off, a removal, a pause or another start writes nothing more.
 */
import { CallFailed } from '../filing/client.ts';
import { installationTokenFor, type AppCredentials } from '../github/app.ts';
import { ownerStillAdmin } from '../settings/mapping.ts';
import { claimAlertScan, raiseReadAlerts, releaseAlertScan, setPause, type Store } from '../settings/store.ts';
import { existingPage } from './existing.ts';
import type { AlertJobInput } from './job.ts';

/** What the read keeps in the job's record. */
export type ReadState = {
  step: 'read';
  /** Names this read in the installation's record of it. */
  stamp: string;
  /** The path of the next page; null before the first. */
  next: string | null;
  /** Whether the repository was found to still belong to the installation. */
  checked: boolean;
  /** Whether the claim made the installation's record from nothing. */
  created: boolean;
};

/** The job a read runs for: its input names the repository. */
export type ReadJob = ReadState & { input: AlertJobInput & { fullName: string }; tries: number; restarts: number };

/** What the read needs of the job that runs it. */
export type ReadHost = {
  store(objects: number): Store;
  credentials(): AppCredentials;
  /** A token of the job's own permissions, limited to its repository; throws when none is issued. */
  token(input: AlertJobInput): Promise<string>;
  /** Persists the job's record. */
  save(job: ReadJob): Promise<void>;
  /** Sets the alarm that runs the next step now. */
  more(): Promise<void>;
  toPrepare(input: AlertJobInput): Promise<void>;
  end(input: AlertJobInput): Promise<void>;
  log(reason: string, input: AlertJobInput, fields?: Record<string, unknown>): void;
};

/** The one read permission of each function's list. */
const READ_PERMISSIONS = {
  codeql: { security_events: 'read' },
  dependabot: { vulnerability_alerts: 'read' },
} as const;
/** The answers that say the list is not available to the installation: permission not accepted, or the feature off. */
const REFUSED = [403, 404, 422];
/** Pages one alarm reads, so that it stays under 50 subrequests: the first alarm also claims and checks. */
const FIRST_PAGES = 5;
const LATER_PAGES = 8;
/** The installation object calls of one alarm: the claim, the end of a pause, a release, and a call for each page. */
const OBJECT_CALLS = 11;

/** A client error that says the installation or the repository is gone; the others may pass. */
const gone = (status: number | null) => status !== null && status >= 400 && status < 500 && ![401, 408, 429].includes(status);

export async function readStep(host: ReadHost, job: ReadJob): Promise<void> {
  const { input, stamp } = job;
  const { installationId, repositoryId, fullName } = input;
  const store = host.store(OBJECT_CALLS);
  let current = job;

  if (!job.checked) {
    const claim = await claimAlertScan(installationId, store, input, stamp);
    if (claim === 'not-due') return host.toPrepare(input);
    if (claim.created !== job.created) await host.save(current = { ...current, created: claim.created });
    // The claim proves nothing: the repository may have left the installation before it, so a token
    // of the repository is asked for after it.
    let token: string;
    try {
      token = await host.token(input);
    } catch (error) {
      if (!(error instanceof CallFailed) || !gone(error.failure.status)) throw error;
      await releaseAlertScan(installationId, store, input, stamp);
      host.log('alerts-read-gone', input);
      return host.end(input);
    }
    if (claim.paused) {
      const admin = await ownerStillAdmin(host.credentials(), { installationId, repositoryId, fullName }, claim.owner, token);
      if (!admin.ok) {
        if (admin.reason !== 'inactive') throw new CallFailed('the owner\'s permission could not be read', admin);
        host.log('alerts-setting-inactive', input);
        return host.toPrepare(input);
      }
      await setPause(installationId, store, input.function, repositoryId, null, stamp);
    }
    await host.save(current = { ...current, checked: true });
  }

  const issued = await installationTokenFor(host.credentials(), installationId, [repositoryId], { ...READ_PERMISSIONS[input.function] });
  if (!issued.ok) {
    if (issued.status === null || !REFUSED.includes(issued.status)) throw new CallFailed('the read token could not be issued', issued);
    host.log('alerts-read-unavailable', input);
    return host.toPrepare(input);
  }

  let read = 0;
  for (let pages = job.checked ? LATER_PAGES : FIRST_PAGES; pages > 0; pages -= 1) {
    const page = await existingPage(issued.data, fullName, input.function, current.next);
    if (page === 'unavailable') {
      host.log('alerts-read-unavailable', input);
      return host.toPrepare(input);
    }
    read += page.alerts.length;
    const answer = await raiseReadAlerts(installationId, store, input, stamp, page.alerts, page.next === null);
    if (answer === 'stale' || page.next === null) {
      host.log(answer === 'stale' ? 'alerts-read-stale' : 'alerts-read', input, { alerts: read });
      return host.toPrepare(input);
    }
    await host.save(current = { ...current, next: page.next });
  }
  await host.save({ ...current, tries: 0 });
  await host.more();
}
