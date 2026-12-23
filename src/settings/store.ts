/*
 * What Plus keeps for one App installation: repository settings, mappings between repositories, the
 * links that point back to mappings and the Notion connections its users made. One SQLite-backed Durable Object per installation holds
 * them, so an installation's data is reached only through its own id. Calls to one object are
 * serialized, so each command runs without another one in between.
 *
 * A link is a claim to check, not proof: the mapping it names may since have been deleted or
 * re-targeted. A removal therefore deletes a mapping elsewhere only while it still names the
 * target the link was written for.
 */
import type { Alert } from '../alerts/types.ts';
import { AlertScans, scanKey, type Claimed, type Scan } from './alert-scans.ts';
import type { Budget } from './budget.ts';
import { LanguageRecords, type Raised, type RaisedRelease } from './languages.ts';
import { SentryAuths, type SentryAuth, type SentryAuthSummary, type SentryChoice, type SentryTarget, type SentryToken } from './sentry-auth.ts';
import type { PublicConnection } from '../sentry/connection.ts';
import type { AppEnv } from '../sentry/integration.ts';
import type { Env } from '../index.ts';
import {
  ALERT_FUNCTIONS,
  LANGUAGE_FUNCTION,
  resolveState,
  type AlertFunction,
  type Choice,
  type DefaultFunction,
  type Owner,
} from './defaults.ts';
import { UpdatesRecords, type UpdatesFiled } from './updates-records.ts';
import { PAUSABLE_FUNCTIONS, type GateMissing, type PausableFunction } from './updates.ts';

export { ALERT_FUNCTIONS, LANGUAGE_FUNCTION, type AlertFunction };

export const FUNCTIONS = ['retest', 'filing', 'notion', 'proposal', 'sentry', 'codeql', 'dependabot', 'language', 'updates'] as const;
export type FunctionName = (typeof FUNCTIONS)[number];

export type RepositoryRef = { installationId: number; repositoryId: number; fullName: string };

/** Held in the source repository's installation. */
export type Mapping = {
  function: FunctionName;
  source: RepositoryRef;
  target: RepositoryRef;
  /** The admin of both repositories who saved it. */
  setBy: { id: number; login: string };
  setAt: string;
};

export type RepositoryEntry = { fullName: string; sections: Partial<Record<FunctionName, unknown>> };

/** Held in the target's installation when it differs from the source's. */
export type Link = {
  targetRepositoryId: number;
  function: FunctionName;
  sourceInstallationId: number;
  sourceRepositoryId: number;
};

/**
 * One GitHub user's connection of one Notion workspace. The tokens leave this object only through
 * the commands that act on that user's own connection or on a mapping that user set.
 */
export type NotionAuth = {
  workspaceId: string;
  workspaceName: string;
  botId: string;
  accessToken: string;
  refreshToken: string | null;
  authorizedBy: { id: number; login: string };
  authorizedAt: string;
};

export type NotionAuthKey = { workspaceId: string; botId: string; userId: number };

export type NotionAuthSummary = Pick<NotionAuth, 'workspaceId' | 'workspaceName' | 'botId' | 'authorizedBy'>;

/** The `notion` section of a repository: the page filed into it, read with its setter's connection. */
export type NotionSection = {
  workspaceId: string;
  botId: string;
  /** 32 lower-case hex digits, without hyphens. */
  pageId: string;
  setBy: { id: number; login: string };
  setAt: string;
};

export type NotionTarget = { fullName: string; section: NotionSection; auth: NotionAuth };

export type NotionTokens = Pick<NotionAuth, 'accessToken' | 'refreshToken'>;

export type NotionUse = { repositoryId: number; section: NotionSection };

/** The `proposal` section of a repository: the saved choice about Worker Proposal sync. */
export type ProposalSection = Choice;

/** The section of an alert function: the saved choice about it. */
export type AlertSection = Choice;

/** One repository's records of an alert function; `account` is its owner, when a person. */
export type AlertScope = { function: AlertFunction; repositoryId: number; account?: Owner | null };

/** A repository whose alerts are to be read; `account` is its owner when a person. */
export type ScanRepository = { id: number; fullName: string; account?: Owner | null };

/** What the object answers about repositories. */
export type StoredRepositories = {
  repositories: Record<number, RepositoryEntry | undefined>;
  mappings: Mapping[];
  /** Who added each repository, or else who installed the App, where recorded. */
  owners: Record<number, Owner | undefined>;
  /** The owner found not to be admin, by repository and function. */
  pauses: Record<number, Partial<Record<PausableFunction, number>> | undefined>;
};

/** `read` marks an alert found by the read of the open alerts, not delivered by a webhook. */
export type WaitingAlert = { version: string; alert: Alert; storedAt: string; origin?: 'read' };

/**
 * What is kept of one alert. A waiting one holds what the request lists, a filed one only the
 * version (the commit, or `none`) it was filed at, and a dismissed one nothing: together they keep
 * a repeated delivery from filing the same alert again.
 */
export type AlertRecord =
  | ({ state: 'waiting' } & WaitingAlert)
  | { state: 'filed'; version: string }
  | { state: 'dismissed' };

/** What the job that files a repository's alerts reads of them. */
export type WaitingAlerts = {
  fullName: string | null;
  /** Who the function files for; null while it is off or waits for confirmation. */
  owner: Owner | null;
  /** Whether a pause is recorded. */
  paused: boolean;
  /** The oldest first. */
  alerts: WaitingAlert[];
  /** The number of the request last written. */
  request: number | null;
  /** Whether the read of the alerts already open is due now. */
  scan: 'due' | 'not-due';
};

/** An alert the job is done with, named as it was read. */
export type SettledAlert = { number: number; version: string; storedAt: string };

/** The ids that name one entry of a Notion workspace's page index. */
export type PageKey = { pageId: string; installationId: number; repositoryId: number };

/** The repositories a removal covers; `all` when the whole installation is removed. */
export type Scope = number[] | 'all';

export type MappingDrop = { key: string; expectedTarget: { installationId: number; repositoryId: number } };

/** What a removal has to delete in one other installation. */
export type Cleanup = { links: string[]; mappings: MappingDrop[] };

export type Dropped = { deleted: number; kept: number };

/** What a removal has to delete elsewhere: in installations, and in the page index of workspaces. */
export type RemovalPlan = {
  installations: Record<number, Cleanup>;
  workspaces: Record<string, PageKey[]>;
  /** The Sentry installations whose index entry goes, only when the whole installation is removed. */
  sentry: string[];
};

export const mappingKey = (name: FunctionName, sourceRepositoryId: number) => `mapping:${name}:${sourceRepositoryId}`;

export const linkKey = (link: Link) =>
  `link:${link.targetRepositoryId}:${link.function}:${link.sourceInstallationId}:${link.sourceRepositoryId}`;

export const repositoryKey = (id: number) => `repo:${id}`;

const notionAuthKey = ({ workspaceId, botId, userId }: NotionAuthKey) => `notion-auth:${workspaceId}:${botId}:${userId}`;

/** The connection a section is read with: always the setter's own. */
export const sectionAuthKey = ({ workspaceId, botId, setBy }: NotionSection): NotionAuthKey =>
  ({ workspaceId, botId, userId: setBy.id });

const summary = ({ workspaceId, workspaceName, botId, authorizedBy }: NotionAuth): NotionAuthSummary =>
  ({ workspaceId, workspaceName, botId, authorizedBy });

const alertPrefix = ({ function: name, repositoryId }: AlertScope) => `alert:${name}:${repositoryId}:`;
const requestKey = ({ function: name, repositoryId }: AlertScope) => `alert-request:${name}:${repositoryId}`;
const INSTALLER = 'installer';
const ownerKey = (repositoryId: number) => `owner:${repositoryId}`;
const pauseKey = (name: PausableFunction, repositoryId: number) => `paused:${name}:${repositoryId}`;
const isAlertFunction = (name: FunctionName): name is AlertFunction => (ALERT_FUNCTIONS as readonly string[]).includes(name);
const isPausableFunction = (name: FunctionName): name is PausableFunction =>
  (PAUSABLE_FUNCTIONS as readonly string[]).includes(name);

const notionSection = (entry: RepositoryEntry | undefined) => entry?.sections.notion as NotionSection | undefined;

type Command =
  | { command: 'get-repositories'; ids: number[] }
  | { command: 'put-section'; installationId: number; repositoryId: number; fullName: string; section: FunctionName; value: unknown }
  | { command: 'delete-section'; repositoryId: number; section: FunctionName }
  | { command: 'turn-off'; repositoryId: number; fullName: string; section: DefaultFunction; value: Choice }
  | { command: 'record-owner'; repositoryIds: number[] | null; owner: Owner }
  | { command: 'set-pause'; installationId: number; function: PausableFunction; repositoryId: number; ownerId: number | null; stamp?: string }
  | { command: 'put-mapping'; mapping: Mapping }
  | { command: 'delete-mapping'; function: FunctionName; sourceRepositoryId: number }
  | { command: 'put-link'; link: Link }
  | { command: 'drop'; links: string[]; mappings: MappingDrop[] }
  | { command: 'plan-removal'; installationId: number; scope: Scope }
  | { command: 'finish-removal'; scope: Scope; done: number[]; workspaces: string[]; sentry: string[] }
  | { command: 'language-raised'; repositoryId: number }
  | { command: 'record-language'; repositoryId: number; releases: RaisedRelease[]; request: number | null; kind?: 'request' | 'owner'; lines?: string[] }
  | { command: 'updates-filed'; repositoryId: number }
  | { command: 'record-updates'; repositoryId: number; request: number }
  | { command: 'updates-gate'; repositoryId: number; setAt: string; missing: GateMissing[] | null }
  | { command: 'put-sentry-auth'; sentryInstallation: string; auth: SentryAuth }
  | { command: 'list-sentry-auths' }
  | { command: 'sentry-token'; sentryInstallation: string; userId: number | null; rejected: string | null }
  | { command: 'save-sentry-project'; repositoryId: number; fullName: string; userId: number; section: PublicConnection }
  | { command: 'sentry-target'; sentryInstallation: string; projectId: string }
  | { command: 'remove-sentry-auth'; sentryInstallation: string; userId: number | null }
  | { command: 'put-notion-auth'; auth: NotionAuth }
  | { command: 'list-notion-auths' }
  | { command: 'get-notion-auth'; key: NotionAuthKey }
  | { command: 'put-notion-section'; repositoryId: number; fullName: string; section: NotionSection }
  | { command: 'delete-notion-section'; repositoryId: number }
  | { command: 'notion-target'; repositoryId: number; workspaceId: string; pageId: string }
  | { command: 'swap-notion-token'; key: NotionAuthKey; usedRefreshToken: string | null; next: NotionTokens }
  | { command: 'plan-notion-revoke'; key: NotionAuthKey }
  | { command: 'finish-notion-revoke'; key: NotionAuthKey }
  | ({ command: 'raise-alert'; alert: Alert; reopened: boolean } & AlertScope)
  | ({ command: 'dismiss-alert'; number: number } & AlertScope)
  | ({ command: 'waiting-alerts' } & AlertScope)
  | { command: 'due-alert-scans'; repositoryId: number; account?: Owner | null }
  | ({ command: 'claim-alert-scan'; stamp: string } & AlertScope)
  | ({ command: 'release-alert-scan'; stamp: string } & AlertScope)
  | ({ command: 'raise-read-alerts'; stamp: string; alerts: Alert[]; last: boolean } & AlertScope)
  | { command: 'start-alert-scans'; installationId: number; repositories: ScanRepository[] }
  | { command: 'permissions-accepted'; installationId: number; repositories: ScanRepository[] }  | ({ command: 'settle-alerts'; alerts: SettledAlert[]; filed: boolean; request: number | null } & AlertScope);

/** The most jobs one alarm wakes, one subrequest each. */
const MAX_WAKES = 40;

/** The most keys one storage call takes. */
export const MAX_KEYS = 128;

/** The part of a Durable Object's storage the installation object uses. */
export type ObjectStorage = {
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
};

export function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += MAX_KEYS) out.push(items.slice(at, at + MAX_KEYS));
  return out;
}

const covers = (scope: Scope, id: number) => scope === 'all' || scope.includes(id);

/** The durable object that holds one installation's data. */
export class PlusInstallation {
  private readonly storage: ObjectStorage;
  private readonly sentry: SentryAuths;
  private readonly languages: LanguageRecords;
  private readonly updates: UpdatesRecords;
  private readonly scans: AlertScans;
  private readonly jobs: Env['ALERT_JOB'];

  /**
   * `env` holds the Sentry integration's secrets, which only renewing a Sentry token needs, and the
   * alert job binding, which the alarm wakes.
   */
  constructor(state: { storage: ObjectStorage }, env: AppEnv & Pick<Env, 'ALERT_JOB'> = {}) {
    this.storage = state.storage;
    this.scans = new AlertScans(state.storage);
    this.jobs = env.ALERT_JOB;
    this.sentry = new SentryAuths(state.storage, env);
    this.languages = new LanguageRecords(state.storage);
    this.updates = new UpdatesRecords(state.storage);
  }

  async fetch(request: Request): Promise<Response> {
    const command = await request.json() as Command;
    return Response.json(await this.run(command));
  }

  private run(command: Command): Promise<unknown> {
    switch (command.command) {
      case 'get-repositories':
        return this.getRepositories(command.ids);
      case 'put-section':
        return this.putAlertAware(command);
      case 'delete-section':
        return this.deleteSection(command.repositoryId, command.section);
      case 'turn-off':
        return this.turnOff(command);
      case 'record-owner':
        return this.recordOwner(command.repositoryIds, command.owner);
      case 'set-pause':
        return this.setPause(command);
      case 'put-mapping':
        return this.putMapping(command.mapping);
      case 'delete-mapping':
        return this.deleteMapping(mappingKey(command.function, command.sourceRepositoryId));
      case 'put-link':
        return this.putLink(command.link);
      case 'drop':
        return this.drop(command.links, command.mappings);
      case 'plan-removal':
        return this.planRemoval(command.installationId, command.scope);
      case 'finish-removal':
        return this.finishRemoval(command.scope, command.done, command.workspaces, command.sentry);
      case 'language-raised':
        return this.languages.raised(command.repositoryId);
      case 'record-language':
        return this.recordLanguage(command);
      case 'updates-filed':
        return this.updates.filed(command.repositoryId);
      case 'record-updates':
        return this.updates.record(command.repositoryId, command.request);
      case 'updates-gate':
        return this.updates.gate(command.repositoryId, command.setAt, command.missing);
      case 'put-sentry-auth':
        return this.sentry.put(command.sentryInstallation, command.auth);
      case 'list-sentry-auths':
        return this.sentry.list();
      case 'sentry-token':
        return this.sentry.token(command.sentryInstallation, command.userId, command.rejected);
      case 'save-sentry-project':
        return this.saveSentryProject(command);
      case 'sentry-target':
        return this.sentry.target(command.sentryInstallation, command.projectId);
      case 'remove-sentry-auth':
        return this.sentry.remove(command.sentryInstallation, command.userId);
      case 'put-notion-auth':
        return this.putNotionAuth(command.auth);
      case 'list-notion-auths':
        return this.listNotionAuths();
      case 'get-notion-auth':
        return this.getNotionAuth(command.key);
      case 'put-notion-section':
        return this.putNotionSection(command);
      case 'delete-notion-section':
        return this.deleteNotionSection(command.repositoryId);
      case 'notion-target':
        return this.notionTarget(command);
      case 'swap-notion-token':
        return this.swapNotionToken(command);
      case 'plan-notion-revoke':
        return this.planNotionRevoke(command.key);
      case 'finish-notion-revoke':
        return this.finishNotionRevoke(command.key);
      case 'raise-alert':
        return this.raiseAlert(command);
      case 'dismiss-alert':
        return this.dismissAlert(command);
      case 'waiting-alerts':
        return this.waitingAlerts(command);
      case 'settle-alerts':
        return this.settleAlerts(command);
      case 'due-alert-scans':
        return this.dueScans(command);
      case 'claim-alert-scan':
        return this.claimScan(command);
      case 'release-alert-scan':
        return this.scans.release(command, command.stamp);
      case 'raise-read-alerts':
        return this.raiseRead(command);
      case 'start-alert-scans':
        return this.startScans(command.installationId, command.repositories, false);
      case 'permissions-accepted':
        return this.startScans(command.installationId, command.repositories, true);
    }
  }

  private async getMany<T>(keys: string[]): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    for (const batch of batches(keys)) {
      for (const [key, value] of await this.storage.get<T>(batch)) found.set(key, value);
    }
    return found;
  }

  private async getOne<T>(key: string): Promise<T | undefined> {
    return (await this.getMany<T>([key])).get(key);
  }

  /** Deletes in calls that are issued together, so that storage commits them atomically. */
  private async remove(keys: string[]): Promise<void> {
    await Promise.all(batches(keys).map((batch) => this.storage.delete(batch)));
  }

  private async getRepositories(ids: number[]) {
    const stored = await this.getMany<RepositoryEntry>(ids.map(repositoryKey));
    const repositories: Record<number, RepositoryEntry> = {};
    for (const id of ids) {
      const entry = stored.get(repositoryKey(id));
      if (entry) repositories[id] = entry;
    }
    const mappings = [...(await this.storage.list<Mapping>({ prefix: 'mapping:' })).values()]
      .filter((mapping) => ids.includes(mapping.source.repositoryId));
    return { repositories, mappings, ...await this.ownership(ids) };
  }

  /** The recorded owner and pauses of each repository. */
  private async ownership(ids: number[]): Promise<Pick<StoredRepositories, 'owners' | 'pauses'>> {
    const stored = await this.getMany<unknown>([
      INSTALLER,
      ...ids.map(ownerKey),
      ...PAUSABLE_FUNCTIONS.flatMap((name) => ids.map((id) => pauseKey(name, id))),
    ]);
    const owners: StoredRepositories['owners'] = {};
    const pauses: StoredRepositories['pauses'] = {};
    for (const id of ids) {
      const owner = stored.get(ownerKey(id)) ?? stored.get(INSTALLER);
      if (owner) owners[id] = owner as Owner;
      for (const name of PAUSABLE_FUNCTIONS) {
        const paused = stored.get(pauseKey(name, id)) as number | undefined;
        if (paused !== undefined) (pauses[id] ??= {})[name] = paused;
      }
    }
    return { owners, pauses };
  }

  /** Saves a section; an alert function that is saved on starts to apply, so its alerts are read. */
  private async putAlertAware({ installationId, repositoryId, fullName, section, value }: Extract<Command, { command: 'put-section' }>) {
    await this.putSection({ repositoryId, fullName, section, value });
    if (isAlertFunction(section) && !(value as Choice).off) await this.startScan(installationId, section, repositoryId, fullName);
    return null;
  }

  private async putSection({ repositoryId, fullName, section, value }: { repositoryId: number; fullName: string; section: FunctionName; value: unknown }) {
    const key = repositoryKey(repositoryId);
    const sections = { ...(await this.getOne<RepositoryEntry>(key))?.sections, [section]: value };
    // A new choice starts without the pause of an earlier owner.
    if (isPausableFunction(section)) await this.remove([pauseKey(section, repositoryId)]);
    await this.storage.put({ [key]: { fullName, sections } satisfies RepositoryEntry });
    return null;
  }

  /** Records that the read of an alert function is due now, and sets the alarm that wakes its job. */
  private async startScan(installationId: number, name: AlertFunction, repositoryId: number, fullName?: string) {
    await this.scans.write({ function: name, repositoryId }, { state: 'start', installationId, ...(fullName ? { fullName } : {}) });
    await this.storage.setAlarm(Date.now());
  }

  /**
   * Stores that a function is off, since a function without a section is on. An alert function's
   * records go first, so that a failure leaves it on, to be turned off again.
   */
  private async turnOff({ repositoryId, fullName, section, value }: Extract<Command, { command: 'turn-off' }>) {
    if (isAlertFunction(section)) await this.removeAlerts({ function: section, repositoryId });
    if (section === LANGUAGE_FUNCTION) await this.remove(await this.languages.keys((id) => id === repositoryId));
    return this.putSection({ repositoryId, fullName, section, value });
  }

  /** Records who installed the App, or with repositories, who added them. */
  private async recordOwner(repositoryIds: number[] | null, owner: Owner) {
    for (const batch of batches(repositoryIds?.map(ownerKey) ?? [INSTALLER])) {
      await this.storage.put(Object.fromEntries(batch.map((key) => [key, owner])));
    }
    return null;
  }

  /**
   * An alert function's pause also touches its read. A new pause stops a read that is running, by
   * giving the record a new stamp, where a record exists. Ending a pause that existed is a start,
   * except for the read that ends its own pause, which passes its `stamp`.
   */
  private async setPause({ installationId, function: name, repositoryId, ownerId, stamp }: Extract<Command, { command: 'set-pause' }>) {
    const key = pauseKey(name, repositoryId);
    const had = (await this.getOne<number>(key)) !== undefined;
    if (ownerId === null) await this.remove([key]);
    else await this.storage.put({ [key]: ownerId });
    if (!isAlertFunction(name)) return null;
    const scope = { function: name, repositoryId };
    const scan = await this.scans.get(scope);
    if (ownerId !== null) {
      if (scan && scan.state !== 'done') {
        await this.scans.write(scope, { state: 'pending', stamp: crypto.randomUUID(), triedAt: new Date().toISOString() });
      }
    } else if (had && !(scan?.state === 'pending' && stamp === scan.stamp)) {
      await this.startScan(installationId, name, repositoryId, (await this.getOne<RepositoryEntry>(repositoryKey(repositoryId)))?.fullName);
    }
    return null;
  }

  /** Deletes one section, and the repository's entry when no section is left. */
  private async deleteSection(repositoryId: number, section: FunctionName) {
    const key = repositoryKey(repositoryId);
    const entry = await this.getOne<RepositoryEntry>(key);
    if (!entry) return null;
    const sections = Object.fromEntries(Object.entries(entry.sections).filter(([name]) => name !== section));
    if (Object.keys(sections).length) await this.storage.put({ [key]: { ...entry, sections } satisfies RepositoryEntry });
    else await this.remove([key]);
    return null;
  }

  private async removeAlerts(scope: AlertScope) {
    const records = [...(await this.storage.list({ prefix: alertPrefix(scope) })).keys()];
    await this.remove([...records, requestKey(scope), scanKey(scope.function, scope.repositoryId), pauseKey(scope.function, scope.repositoryId)]);
  }

  /** The keys of the alert records of every alert function, for the repositories in scope. */
  private async alertKeys(scope: Scope): Promise<string[]> {
    const keys: string[] = [];
    for (const name of ALERT_FUNCTIONS) {
      for (const prefix of [`alert:${name}:`, `alert-request:${name}:`, `alert-scan:${name}:`]) {
        const found = [...(await this.storage.list({ prefix })).keys()];
        keys.push(...found.filter((key) => covers(scope, Number(key.split(':')[2]))));
      }
    }
    return keys;
  }

  /** The entry of the repository, and whether and for whom an alert function is on there. */
  private async alertState({ function: name, repositoryId, account }: Omit<AlertScope, 'function'> & { function: AlertFunction | typeof LANGUAGE_FUNCTION }) {
    const entry = await this.getOne<RepositoryEntry>(repositoryKey(repositoryId));
    const { owners, pauses } = await this.ownership([repositoryId]);
    const choice = entry?.sections[name] as AlertSection | undefined;
    const { owner } = resolveState({ choice, recorded: owners[repositoryId], account });
    return { entry, owner, paused: pauses[repositoryId]?.[name] !== undefined };
  }

  /** Records raised releases, unless the function is no longer on: nothing written after a turn-off outlives it. */
  private async recordLanguage({ repositoryId, releases, request, kind, lines }: Extract<Command, { command: 'record-language' }>) {
    if (!(await this.alertState({ function: LANGUAGE_FUNCTION, repositoryId })).owner) return 'off';
    await this.languages.record(repositoryId, releases, request, kind, lines);
    return 'recorded';
  }

  /** Stores an alert to file, unless it was already filed at its version or was dismissed. */
  private async raiseAlert({ alert, reopened, ...scope }: Extract<Command, { command: 'raise-alert' }>) {
    if (!(await this.alertState(scope)).owner) return 'off';
    const key = `${alertPrefix(scope)}${alert.number}`;
    const known = await this.getOne<AlertRecord>(key);
    const version = alert.commit ?? 'none';
    if (known?.state === 'filed' && known.version === version) return 'known';
    // Only a reopening ends a dismissal.
    if (known?.state === 'dismissed' && !reopened) return 'known';
    if (known?.state !== 'waiting' || known.version !== version) {
      const record: AlertRecord = { state: 'waiting', version, alert, storedAt: new Date().toISOString() };
      await this.storage.put({ [key]: record });
    }
    return 'waiting';
  }

  private async dismissAlert({ number, ...scope }: Extract<Command, { command: 'dismiss-alert' }>) {
    if (!(await this.alertState(scope)).owner) return null;
    await this.storage.put({ [`${alertPrefix(scope)}${number}`]: { state: 'dismissed' } satisfies AlertRecord });
    return null;
  }

  private async waitingAlerts(scope: Extract<Command, { command: 'waiting-alerts' }>): Promise<WaitingAlerts> {
    const { entry, owner, paused } = await this.alertState(scope);
    const records = await this.storage.list<AlertRecord>({ prefix: alertPrefix(scope) });
    const alerts = [...records.values()]
      .flatMap((record): WaitingAlert[] => (record.state === 'waiting'
        ? [{ version: record.version, alert: record.alert, storedAt: record.storedAt, ...(record.origin ? { origin: record.origin } : {}) }]
        : []))
      .sort((a, b) => a.storedAt.localeCompare(b.storedAt) || a.alert.number - b.alert.number);
    const request = await this.getOne<number>(requestKey(scope));
    const scan = owner && await this.scans.due(scope) ? 'due' : 'not-due';
    return { fullName: entry?.fullName ?? null, owner, paused, alerts, request: request ?? null, scan };
  }

  /**
   * Marks the named alerts filed, or drops them so that a redelivery can raise them again. One
   * that no longer waits as it was read, raised again since at another commit or dismissed, stays.
   * When none of the named alerts has a record any more, they were removed meanwhile and nothing is
   * written. Repeating it changes nothing.
   */
  private async settleAlerts({ alerts, filed, request, ...scope }: Extract<Command, { command: 'settle-alerts' }>) {
    if (!(await this.alertState(scope)).owner) return null;
    const keyOf = ({ number }: SettledAlert) => `${alertPrefix(scope)}${number}`;
    const stored = await this.getMany<AlertRecord>(alerts.map(keyOf));
    if (alerts.length && !stored.size) return null;
    const ended = alerts.filter((settled) => {
      const record = stored.get(keyOf(settled));
      return record?.state === 'waiting' && record.version === settled.version && record.storedAt === settled.storedAt;
    });
    const writes: Record<string, unknown> = {};
    if (filed) {
      for (const settled of ended) writes[keyOf(settled)] = { state: 'filed', version: settled.version } satisfies AlertRecord;
    } else {
      await this.remove(ended.map(keyOf));
    }
    if (request !== null) writes[requestKey(scope)] = request;
    if (Object.keys(writes).length) await this.storage.put(writes);
    if (filed) {
      await this.scans.settled(scope);
    } else if (ended.some((settled) => (stored.get(keyOf(settled)) as { origin?: string }).origin === 'read') && await this.scans.get(scope)) {
      // Read alerts that were dropped are read again after the hour.
      await this.scans.write(scope, { state: 'pending', stamp: crypto.randomUUID(), triedAt: new Date().toISOString() });
    }
    return null;
  }

  /** Which alert functions have a read due for the repository, for the event that pokes it. */
  private async dueScans({ repositoryId, account }: Extract<Command, { command: 'due-alert-scans' }>) {
    const due: AlertFunction[] = [];
    for (const name of ALERT_FUNCTIONS) {
      const scope = { function: name, repositoryId, account };
      if ((await this.alertState(scope)).owner && await this.scans.due(scope)) due.push(name);
    }
    const entry = await this.getOne<RepositoryEntry>(repositoryKey(repositoryId));
    return { due, fullName: entry?.fullName ?? null };
  }

  private async claimScan({ stamp, ...scope }: Extract<Command, { command: 'claim-alert-scan' }>): Promise<Claimed | 'not-due'> {
    const { entry, owner, paused } = await this.alertState(scope);
    if (!owner) return 'not-due';
    const claimed = await this.scans.claim(scope, stamp);
    return claimed ? { owner, paused, fullName: entry?.fullName ?? null, created: claimed.created } : 'not-due';
  }

  /** Stores the alerts of a page of the read, only while the function is on and the read holds its stamp. */
  private async raiseRead({ stamp, alerts, last, ...scope }: Extract<Command, { command: 'raise-read-alerts' }>) {
    if (!(await this.alertState(scope)).owner) return 'stale';
    return this.scans.raise(scope, stamp, alerts, last);
  }

  /**
   * Makes the read due now for the named repositories, for the alert functions that are not saved
   * off. With `others`, the reads of the installation's other repositories that were tried before are
   * deleted, so that each is due at its next event.
   */
  private async startScans(installationId: number, repositories: ScanRepository[], others: boolean): Promise<null> {
    const entries = await this.getMany<RepositoryEntry>(repositories.map(({ id }) => repositoryKey(id)));
    const writes: Record<string, Scan> = {};
    for (const { id, fullName, account } of repositories) {
      for (const name of ALERT_FUNCTIONS) {
        if ((entries.get(repositoryKey(id))?.sections[name] as AlertSection | undefined)?.off) continue;
        writes[scanKey(name, id)] = { state: 'start', installationId, fullName, ...(account ? { account } : {}) };
      }
    }
    if (others) {
      const named = new Set(repositories.map(({ id }) => id));
      const stored = await this.storage.list<Scan>({ prefix: 'alert-scan:' });
      await this.remove([...stored].filter(([key, scan]) => scan.state === 'pending' && !named.has(Number(key.split(':')[2]))).map(([key]) => key));
    }
    if (Object.keys(writes).length) {
      await this.scans.put(writes);
      await this.storage.setAlarm(Date.now());
    }
    return null;
  }

  /** Wakes the job of each repository whose function started to apply, and marks those woken. */
  async alarm(): Promise<void> {
    const jobs = this.jobs;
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
    const now = await this.getMany<Scan>(woken.map(([key]) => key));
    const marks = Object.fromEntries(woken
      .filter(([key, scan]) => JSON.stringify(now.get(key)) === JSON.stringify(scan))
      .map(([key, scan]): [string, Scan] => [key, { ...scan, woken: true }]));
    if (Object.keys(marks).length) await this.scans.put(marks);
    if (starts.length > batch.length) await this.storage.setAlarm(Date.now());
    if (woken.length < batch.length) throw new Error('an alert job could not be woken');
  }

  private async putMapping(mapping: Mapping) {
    const key = mappingKey(mapping.function, mapping.source.repositoryId);
    const previous = await this.getOne<Mapping>(key);
    await this.storage.put({ [key]: mapping });
    return previous ?? null;
  }

  private async deleteMapping(key: string) {
    const deleted = await this.getOne<Mapping>(key);
    await this.remove([key]);
    return deleted ?? null;
  }

  private async putLink(link: Link) {
    const { sourceInstallationId, sourceRepositoryId } = link;
    await this.storage.put({ [linkKey(link)]: { sourceInstallationId, sourceRepositoryId } });
    return null;
  }

  private async putNotionAuth(auth: NotionAuth) {
    const { workspaceId, botId, authorizedBy } = auth;
    await this.storage.put({ [notionAuthKey({ workspaceId, botId, userId: authorizedBy.id })]: auth });
    return null;
  }

  private async listNotionAuths() {
    return [...(await this.storage.list<NotionAuth>({ prefix: 'notion-auth:' })).values()].map(summary);
  }

  private async getNotionAuth(key: NotionAuthKey) {
    return await this.getOne<NotionAuth>(notionAuthKey(key)) ?? null;
  }

  /** Writes nothing when the setter's connection is gone, so that no section outlives its revocation. */
  private async putNotionSection({ repositoryId, fullName, section }: Extract<Command, { command: 'put-notion-section' }>) {
    if (!await this.getNotionAuth(sectionAuthKey(section))) return { ok: false as const };
    const previous = notionSection(await this.getOne<RepositoryEntry>(repositoryKey(repositoryId))) ?? null;
    await this.putSection({ repositoryId, fullName, section: 'notion', value: section });
    return { ok: true as const, previous };
  }

  /** Saves the section of a chosen Sentry project, unless the connection does not allow it. */
  private async saveSentryProject({ repositoryId, fullName, userId, section }: Extract<Command, { command: 'save-sentry-project' }>) {
    const choice = await this.sentry.choice(section.sentryInstallation, userId, repositoryId, section.projectId);
    if (choice === 'saved') {
      await this.putSection({ repositoryId, fullName, section: 'sentry', value: section });
    }
    return choice;
  }

  /** The entry without its Notion section; the other sections stay. */
  private withoutNotion({ fullName, sections }: RepositoryEntry): RepositoryEntry {
    return { fullName, sections: Object.fromEntries(Object.entries(sections).filter(([name]) => name !== 'notion')) };
  }

  private async deleteNotionSection(repositoryId: number) {
    const key = repositoryKey(repositoryId);
    const entry = await this.getOne<RepositoryEntry>(key);
    const section = notionSection(entry);
    if (!entry || !section) return null;
    await this.storage.put({ [key]: this.withoutNotion(entry) });
    return section;
  }

  private async notionTarget({ repositoryId, workspaceId, pageId }: Extract<Command, { command: 'notion-target' }>) {
    const entry = await this.getOne<RepositoryEntry>(repositoryKey(repositoryId));
    const section = notionSection(entry);
    if (!entry || section?.workspaceId !== workspaceId || section.pageId !== pageId) return null;
    const auth = await this.getNotionAuth(sectionAuthKey(section));
    if (!auth || auth.authorizedBy.id !== section.setBy.id) return null;
    return { fullName: entry.fullName, section, auth };
  }

  /** Stores new tokens only over the refresh token they were obtained with. */
  private async swapNotionToken({ key, usedRefreshToken, next }: Extract<Command, { command: 'swap-notion-token' }>) {
    const auth = await this.getNotionAuth(key);
    if (!auth || auth.refreshToken !== usedRefreshToken) return auth;
    const updated = { ...auth, accessToken: next.accessToken, refreshToken: next.refreshToken };
    await this.storage.put({ [notionAuthKey(key)]: updated });
    return updated;
  }

  /** The repositories whose section is read with the connection `key`. */
  private async notionUses(key: NotionAuthKey) {
    const uses: (NotionUse & { storageKey: string; entry: RepositoryEntry })[] = [];
    for (const [storageKey, entry] of await this.storage.list<RepositoryEntry>({ prefix: 'repo:' })) {
      const section = notionSection(entry);
      if (!section || notionAuthKey(sectionAuthKey(section)) !== notionAuthKey(key)) continue;
      uses.push({ repositoryId: Number(storageKey.slice('repo:'.length)), section, storageKey, entry });
    }
    return uses;
  }

  private async planNotionRevoke(key: NotionAuthKey) {
    const uses = await this.notionUses(key);
    return {
      auth: await this.getNotionAuth(key),
      uses: uses.map(({ repositoryId, section }) => ({ repositoryId, section })),
    };
  }

  private async finishNotionRevoke(key: NotionAuthKey) {
    const uses = await this.notionUses(key);
    await this.remove([notionAuthKey(key)]);
    for (const { storageKey, entry } of uses) await this.storage.put({ [storageKey]: this.withoutNotion(entry) });
    return uses.map(({ repositoryId, section }) => ({ repositoryId, section }));
  }

  /** Deletes the links, and each mapping that still names the target it is expected to name. */
  private async drop(links: string[], entries: MappingDrop[]): Promise<Dropped> {
    const stored = await this.getMany<Mapping>(entries.map((entry) => entry.key));
    const matched: string[] = [];
    let kept = 0;
    for (const { key, expectedTarget } of entries) {
      const mapping = stored.get(key);
      if (!mapping) continue;
      const { installationId, repositoryId } = mapping.target;
      if (installationId === expectedTarget.installationId && repositoryId === expectedTarget.repositoryId) matched.push(key);
      else kept += 1;
    }
    await this.remove([...links, ...matched]);
    return { deleted: matched.length, kept };
  }

  /** The link keys of this installation, with the target repository and function in each key. */
  private async links(scope: Scope) {
    const stored = await this.storage.list<{ sourceInstallationId: number; sourceRepositoryId: number }>({ prefix: 'link:' });
    return [...stored].map(([key, source]) => {
      const [, target, name] = key.split(':');
      return { key, targetRepositoryId: Number(target), function: name as FunctionName, ...source };
    }).filter((link) => covers(scope, link.targetRepositoryId));
  }

  /** The Notion sections of the repositories in scope. */
  private async notionSections(scope: Scope): Promise<[number, NotionSection][]> {
    const entries = scope === 'all'
      ? await this.storage.list<RepositoryEntry>({ prefix: 'repo:' })
      : await this.getMany<RepositoryEntry>(scope.map(repositoryKey));
    return [...entries].flatMap(([key, entry]): [number, NotionSection][] => {
      const section = notionSection(entry);
      return section ? [[Number(key.slice('repo:'.length)), section]] : [];
    });
  }

  /**
   * Reads only: what a removal has to delete in other installations, by installation id, and in the
   * page index of Notion workspaces, by workspace id.
   */
  private async planRemoval(installationId: number, scope: Scope): Promise<RemovalPlan> {
    const workspaces: Record<string, PageKey[]> = {};
    for (const [repositoryId, { workspaceId, pageId }] of await this.notionSections(scope)) {
      (workspaces[workspaceId] ??= []).push({ pageId, installationId, repositoryId });
    }
    const plan: Record<number, Cleanup> = {};
    const cleanup = (id: number) => plan[id] ??= { links: [], mappings: [] };
    for (const mapping of (await this.storage.list<Mapping>({ prefix: 'mapping:' })).values()) {
      const { source, target } = mapping;
      if (!covers(scope, source.repositoryId) || target.installationId === source.installationId) continue;
      cleanup(target.installationId).links.push(linkKey({
        targetRepositoryId: target.repositoryId,
        function: mapping.function,
        sourceInstallationId: source.installationId,
        sourceRepositoryId: source.repositoryId,
      }));
    }
    for (const link of await this.links(scope)) {
      cleanup(link.sourceInstallationId).mappings.push({
        key: mappingKey(link.function, link.sourceRepositoryId),
        expectedTarget: { installationId, repositoryId: link.targetRepositoryId },
      });
    }
    return { installations: plan, workspaces, sentry: scope === 'all' ? await this.sentry.indexed() : [] };
  }

  /**
   * Deletes this installation's data of the removed repositories. A mapping or link whose other
   * side lies in an installation not in `done`, and a repository whose Notion section names a
   * workspace not in `workspaces`, is kept, as the record of what is left to clean up; `kept` counts
   * them. Such a repository keeps its Notion section only. Removing the whole installation deletes
   * its Notion and Sentry connections whatever is kept; a Sentry installation not in `sentry`
   * leaves a marker of its index entry, which counts as kept.
   */
  private async finishRemoval(scope: Scope, done: number[], workspaces: string[], sentry: string[]): Promise<{ kept: number }> {
    const keys: string[] = [];
    const pending = new Set((await this.notionSections(scope))
      .filter(([, section]) => !workspaces.includes(section.workspaceId))
      .map(([repositoryId]) => repositoryKey(repositoryId)));
    let kept = pending.size;
    if (scope === 'all') {
      const left = await this.sentry.leave(sentry);
      keys.push(...left.keys);
      kept += left.kept;
    }
    for (const [key, { source, target }] of await this.storage.list<Mapping>({ prefix: 'mapping:' })) {
      const across = target.installationId !== source.installationId;
      const targetRemoved = !across && covers(scope, target.repositoryId);
      if (!covers(scope, source.repositoryId) && !targetRemoved) continue;
      if (across && !done.includes(target.installationId)) kept += 1;
      else keys.push(key);
    }
    for (const link of await this.links(scope)) {
      if (done.includes(link.sourceInstallationId)) keys.push(link.key);
      else kept += 1;
    }
    // The alert records go with their repository, also one whose Notion section is kept.
    keys.push(...await this.alertKeys(scope));
    keys.push(...await this.languages.keys((id) => covers(scope, id)));
    keys.push(...await this.updates.keys((id) => covers(scope, id)));
    const paused = [...(await this.storage.list({ prefix: 'paused:' })).keys()];
    keys.push(...paused.filter((key) => covers(scope, Number(key.split(':')[2]))));
    keys.push(...scope === 'all' ? [INSTALLER, ...(await this.storage.list({ prefix: 'owner:' })).keys()] : scope.map(ownerKey));
    if (scope === 'all') {
      if (!kept) {
        await this.storage.deleteAll();
        return { kept };
      }
      keys.push(...(await this.storage.list({ prefix: 'repo:' })).keys());
      keys.push(...(await this.storage.list({ prefix: 'notion-auth:' })).keys());
    } else {
      keys.push(...scope.map(repositoryKey));
    }
    await this.remove(keys.filter((key) => !pending.has(key)));
    // A kept entry records only what is left to drop: its other sections, credentials included, go now.
    for (const [key, entry] of await this.getMany<RepositoryEntry>([...pending])) {
      const section = notionSection(entry);
      await this.storage.put({ [key]: { fullName: entry.fullName, sections: { notion: section } } satisfies RepositoryEntry });
    }
    return { kept };
  }
}

/** The Durable Object namespace of the installation objects, as far as the Worker uses it. */
export type ObjectNamespace = {
  idFromName(name: string): object;
  get(id: object): { fetch(request: Request): Promise<Response> };
};

/** The namespace and the budget of the request that uses it. */
export type Store = { objects: ObjectNamespace; budget: Budget };

/** Sends one command to the object of `installationId`, and to no other. Throws on any failure. */
async function send<T>(installationId: number, { objects, budget }: Store, command: Command): Promise<T> {
  if (!budget.takeObject()) throw new Error('the request budget has no object call left');
  const stub = objects.get(objects.idFromName(String(installationId)));
  const answer = await stub.fetch(new Request('https://plus-installation/', { method: 'POST', body: JSON.stringify(command) }));
  if (!answer.ok) throw new Error('the installation object failed');
  return await answer.json() as T;
}

export const getRepositories = (installationId: number, store: Store, ids: number[]) =>
  send<StoredRepositories>(installationId, store, { command: 'get-repositories', ids });

export const putSection = (
  installationId: number,
  store: Store,
  repository: { id: number; fullName: string },
  section: FunctionName,
  value: unknown,
) => send<null>(installationId, store, {
  command: 'put-section',
  installationId,
  repositoryId: repository.id,
  fullName: repository.fullName,
  section,
  value,
});

export const deleteSection = (installationId: number, store: Store, repositoryId: number, section: FunctionName) =>
  send<null>(installationId, store, { command: 'delete-section', repositoryId, section });

/** Turns off a function that is on by default, deleting what an alert function recorded. */
export const turnOff = (
  installationId: number,
  store: Store,
  repository: { id: number; fullName: string },
  section: DefaultFunction,
  setBy: Owner,
) => send<null>(installationId, store, {
  command: 'turn-off',
  repositoryId: repository.id,
  fullName: repository.fullName,
  section,
  value: { off: true, setBy, setAt: new Date().toISOString() },
});

/** Records `owner` as who installed the App, or with repository ids, as who added them. */
export const recordOwner = (installationId: number, store: Store, owner: Owner, repositoryIds: number[] | null = null) =>
  send<null>(installationId, store, { command: 'record-owner', repositoryIds, owner });

/**
 * Records that `ownerId` was found not to be admin; null ends the pause. A read of the alerts that
 * ends its own pause passes its `stamp`.
 */
export const setPause = (
  installationId: number,
  store: Store,
  name: PausableFunction,
  repositoryId: number,
  ownerId: number | null,
  stamp?: string,
) => send<null>(installationId, store, { command: 'set-pause', installationId, function: name, repositoryId, ownerId, stamp });

/** Writes the mapping and returns the one it replaced. */
export const putMapping = (installationId: number, store: Store, mapping: Mapping) =>
  send<Mapping | null>(installationId, store, { command: 'put-mapping', mapping });

/** Deletes the mapping and returns it. */
export const deleteMapping = (installationId: number, store: Store, name: FunctionName, sourceRepositoryId: number) =>
  send<Mapping | null>(installationId, store, { command: 'delete-mapping', function: name, sourceRepositoryId });

export const putLink = (installationId: number, store: Store, link: Link) =>
  send<null>(installationId, store, { command: 'put-link', link });

/** Deletes the link keys, and the mappings that still name their expected target. */
export const drop = (installationId: number, store: Store, { links = [], mappings = [] }: Partial<Cleanup>) =>
  send<Dropped>(installationId, store, { command: 'drop', links, mappings });

export const planRemoval = (installationId: number, store: Store, scope: Scope) =>
  send<RemovalPlan>(installationId, store, { command: 'plan-removal', installationId, scope });

export const finishRemoval = (
  installationId: number,
  store: Store,
  scope: Scope,
  done: number[],
  workspaces: string[] = [],
  sentry: string[] = [],
) => send<{ kept: number }>(installationId, store, { command: 'finish-removal', scope, done, workspaces, sentry });

export const putSentryAuth = (installationId: number, store: Store, sentryInstallation: string, auth: SentryAuth) =>
  send<null>(installationId, store, { command: 'put-sentry-auth', sentryInstallation, auth });

export const listSentryAuths = (installationId: number, store: Store) =>
  send<SentryAuthSummary[]>(installationId, store, { command: 'list-sentry-auths' });

/** A token of the connection; `rejected` names one Sentry refused, to be replaced. */
export const sentryToken = (
  installationId: number,
  store: Store,
  sentryInstallation: string,
  userId: number | null = null,
  rejected: string | null = null,
) => send<SentryToken>(installationId, store, { command: 'sentry-token', sentryInstallation, userId, rejected });

export const saveSentryProject = (
  installationId: number,
  store: Store,
  repository: { id: number; fullName: string },
  userId: number,
  section: PublicConnection,
) => send<SentryChoice>(installationId, store, {
  command: 'save-sentry-project',
  repositoryId: repository.id,
  fullName: repository.fullName,
  userId,
  section,
});

export const sentryTarget = (installationId: number, store: Store, sentryInstallation: string, projectId: string) =>
  send<SentryTarget | null>(installationId, store, { command: 'sentry-target', sentryInstallation, projectId });

export const removeSentryAuth = (
  installationId: number,
  store: Store,
  sentryInstallation: string,
  userId: number | null = null,
) => send<boolean>(installationId, store, { command: 'remove-sentry-auth', sentryInstallation, userId });

export const putNotionAuth = (installationId: number, store: Store, auth: NotionAuth) =>
  send<null>(installationId, store, { command: 'put-notion-auth', auth });

export const listNotionAuths = (installationId: number, store: Store) =>
  send<NotionAuthSummary[]>(installationId, store, { command: 'list-notion-auths' });

export const getNotionAuth = (installationId: number, store: Store, key: NotionAuthKey) =>
  send<NotionAuth | null>(installationId, store, { command: 'get-notion-auth', key });

/** Writes the section and returns the one it replaced; refused when the setter's connection is gone. */
export const putNotionSection = (
  installationId: number,
  store: Store,
  repository: { id: number; fullName: string },
  section: NotionSection,
) => send<{ ok: true; previous: NotionSection | null } | { ok: false }>(installationId, store, {
  command: 'put-notion-section',
  repositoryId: repository.id,
  fullName: repository.fullName,
  section,
});

/** Deletes the section and returns it. */
export const deleteNotionSection = (installationId: number, store: Store, repositoryId: number) =>
  send<NotionSection | null>(installationId, store, { command: 'delete-notion-section', repositoryId });

/** The mapping an event of the page may be filed into, only while the repository's section says so. */
export const notionTarget = (
  installationId: number,
  store: Store,
  repositoryId: number,
  workspaceId: string,
  pageId: string,
) => send<NotionTarget | null>(installationId, store, { command: 'notion-target', repositoryId, workspaceId, pageId });

export const swapNotionToken = (
  installationId: number,
  store: Store,
  key: NotionAuthKey,
  usedRefreshToken: string | null,
  next: NotionTokens,
) => send<NotionAuth | null>(installationId, store, { command: 'swap-notion-token', key, usedRefreshToken, next });

/** Reads only: the connection and the repositories that use it. */
export const planNotionRevoke = (installationId: number, store: Store, key: NotionAuthKey) =>
  send<{ auth: NotionAuth | null; uses: NotionUse[] }>(installationId, store, { command: 'plan-notion-revoke', key });

/** Deletes the connection and every section that uses it, and returns those sections. */
export const finishNotionRevoke = (installationId: number, store: Store, key: NotionAuthKey) =>
  send<NotionUse[]>(installationId, store, { command: 'finish-notion-revoke', key });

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
) => send<'off' | 'recorded'>(installationId, store, { command: 'record-language', repositoryId, releases, request, kind, lines });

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
