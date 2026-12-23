/*
 * The calls of the installation object for the records of the alert functions, including the read
 * of the open alerts, of Language security updates and of Dependency updates: one object call
 * each, which throws on any failure.
 */
import type { Alert } from '../alerts/types.ts';
import type { Claimed } from './alert-scans.ts';
import type { Raised, RaisedRelease } from './languages.ts';
import type { AlertFunction, Owner } from './defaults.ts';
import { send, type AlertScope, type ScanRepository, type SettledAlert, type Store, type WaitingAlerts } from './store.ts';
import type { UpgradeRaised } from './upgrade-records.ts';
import type { UpdatesFiled } from './updates-records.ts';
import type { GateMissing } from './updates.ts';

/** The alert functions whose read of the open alerts is due for the repository, and its stored name. */
export const dueAlertScans = (installationId: number, store: Store, repositoryId: number, account: Owner | null) =>
  send<{ due: AlertFunction[]; fullName: string | null }>(installationId, store, { command: 'due-alert-scans', repositoryId, account });

/** Starts the read with `stamp`; `not-due` when it is not due, or the function is not on. */
export const claimAlertScan = (installationId: number, store: Store, scope: AlertScope, stamp: string) =>
  send<Claimed | 'not-due'>(installationId, store, { command: 'claim-alert-scan', ...scope, stamp });

/** Deletes the read's record while it is still the one claimed with `stamp`. */
export const releaseAlertScan = (installationId: number, store: Store, scope: AlertScope, stamp: string) =>
  send<null>(installationId, store, { command: 'release-alert-scan', ...scope, stamp });

/** Stores a page of alerts found by the read; `stale` when the read no longer holds `stamp`. */
export const raiseReadAlerts = (
  installationId: number,
  store: Store,
  scope: AlertScope,
  stamp: string,
  alerts: Alert[],
  last: boolean,
) => send<'stale' | 'raised'>(installationId, store, { command: 'raise-read-alerts', ...scope, stamp, alerts, last });

/** Makes the read due now for the repositories, for the alert functions that are not saved off. */
export const startAlertScans = (installationId: number, store: Store, repositories: ScanRepository[]) =>
  send<null>(installationId, store, { command: 'start-alert-scans', installationId, repositories });

/** Starts the reads of the named repositories, and leaves the other tried ones due at their next event. */
export const permissionsAccepted = (installationId: number, store: Store, repositories: ScanRepository[]) =>
  send<null>(installationId, store, { command: 'permissions-accepted', installationId, repositories });

/** Keeps an alert to file: `off` while the function is not on, `known` when it needs no filing. */
export const raiseAlert = (installationId: number, store: Store, scope: AlertScope, alert: Alert, reopened: boolean) =>
  send<'off' | 'known' | 'waiting'>(installationId, store, { command: 'raise-alert', ...scope, alert, reopened });

export const dismissAlert = (installationId: number, store: Store, scope: AlertScope, number: number) =>
  send<null>(installationId, store, { command: 'dismiss-alert', ...scope, number });

export const waitingAlerts = (installationId: number, store: Store, scope: AlertScope) =>
  send<WaitingAlerts>(installationId, store, { command: 'waiting-alerts', ...scope });

/** Ends alerts the job read; `request`, when given, replaces the stored number of the last request. */
export const settleAlerts = (
  installationId: number,
  store: Store,
  scope: AlertScope,
  alerts: SettledAlert[],
  filed: boolean,
  request: number | null = null,
) => send<null>(installationId, store, { command: 'settle-alerts', ...scope, alerts, filed, request });

/** The releases already raised for a repository, and the number of the request last written there. */
export const languageRaised = (installationId: number, store: Store, repositoryId: number) =>
  send<Raised>(installationId, store, { command: 'language-raised', repositoryId });

/** Records raised releases; 'off' when the function is no longer on, and nothing is written. */
export const recordLanguage = (
  installationId: number,
  store: Store,
  repositoryId: number,
  releases: RaisedRelease[],
  request: number | null,
  kind?: 'request' | 'owner',
  lines?: string[],
  account: Owner | null = null,
) => send<'off' | 'recorded'>(installationId, store, { command: 'record-language', repositoryId, releases, request, kind, lines, account });

/** The targets already raised for a repository, by `<language>:<target line>`. */
export const upgradeRaised = (installationId: number, store: Store, repositoryId: number) =>
  send<UpgradeRaised>(installationId, store, { command: 'upgrade-raised', repositoryId });

/** Records a raised target; 'off' when the function is no longer on, and nothing is written. */
export const recordUpgrade = (
  installationId: number,
  store: Store,
  repositoryId: number,
  language: string,
  target: string,
  ends: string[],
  request: number,
  account: Owner | null = null,
) => send<'off' | 'recorded'>(installationId, store, { command: 'record-upgrade', repositoryId, language, target, ends, request, account });

/** When and as which Issue Plus last filed the Dependency updates request of a repository; null if never. */
export const updatesFiled = (installationId: number, store: Store, repositoryId: number) =>
  send<UpdatesFiled | null>(installationId, store, { command: 'updates-filed', repositoryId });

/** Records the request just filed; 'off' when the function is no longer on, and nothing is written. */
export const recordUpdates = (installationId: number, store: Store, repositoryId: number, request: number) =>
  send<'off' | 'recorded'>(installationId, store, { command: 'record-updates', repositoryId, request });

/** Writes or, with null, clears the lost gate of the choice saved at `setAt`; 'changed' when that choice is gone. */
export const updatesGate = (
  installationId: number,
  store: Store,
  repositoryId: number,
  setAt: string,
  missing: GateMissing[] | null,
) => send<'written' | 'changed'>(installationId, store, { command: 'updates-gate', repositoryId, setAt, missing });
