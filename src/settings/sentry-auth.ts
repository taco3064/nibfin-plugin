/*
 * The Sentry organizations connected through the public integration, as one installation's object
 * keeps them (Proposal R13.6, R13.10): a token per Sentry installation, renewed when it is needed,
 * and the `sentry` sections that file its projects into repositories.
 */
import { isPublic, type PublicConnection, type SentryConnectionSection } from '../sentry/connection.ts';
import { newSentryToken, type AppEnv } from '../sentry/integration.ts';
import type { ObjectStorage, RepositoryEntry } from './store.ts';

/** One connected Sentry organization. The token leaves the object only to read from Sentry. */
export type SentryAuth = {
  organization: string;
  token: string;
  expiresAt: string;
  /** Only this user may choose its projects or remove it. */
  connectedBy: { id: number; login: string };
  connectedAt: string;
};

/** A connection without its token. */
export type SentryAuthSummary = Pick<SentryAuth, 'organization' | 'connectedBy'> & { sentryInstallation: string };

export type SentryToken =
  | { state: 'ok'; token: string; organization: string }
  /** `failed`: Sentry gave no usable token. */
  | { state: 'gone' | 'not-yours' | 'failed' };

export type SentryChoice = 'saved' | 'gone' | 'not-yours' | 'taken';

export type SentryTarget = { repositoryId: number; fullName: string; connection: PublicConnection };

const AUTH = 'sentry-auth:';
/** Left by a removal for an index entry it could not delete; it holds no credential. */
const LEFT = 'sentry-left:';
/** A token with less time left than this is renewed before it is handed out. */
const MARGIN_MS = 5 * 60_000;

export const sentryAuthKey = (sentryInstallation: string) => `${AUTH}${sentryInstallation}`;

const sectionOf = (entry: RepositoryEntry): PublicConnection | undefined => {
  const section = entry.sections.sentry as SentryConnectionSection | undefined;
  return section && isPublic(section) ? section : undefined;
};

const usable = (auth: SentryAuth): SentryToken => ({ state: 'ok', token: auth.token, organization: auth.organization });

export class SentryAuths {
  private readonly storage: ObjectStorage;
  private readonly env: AppEnv;
  /** The refreshes under way. Requests that arrive meanwhile share them, since each new token ends the last. */
  private readonly refreshing = new Map<string, Promise<SentryToken>>();

  constructor(storage: ObjectStorage, env: AppEnv) {
    this.storage = storage;
    this.env = env;
  }

  private async get(sentryInstallation: string): Promise<SentryAuth | undefined> {
    const key = sentryAuthKey(sentryInstallation);
    return (await this.storage.get<SentryAuth>([key])).get(key);
  }

  async put(sentryInstallation: string, auth: SentryAuth): Promise<null> {
    await this.storage.put({ [sentryAuthKey(sentryInstallation)]: auth });
    return null;
  }

  async list(): Promise<SentryAuthSummary[]> {
    return [...await this.storage.list<SentryAuth>({ prefix: AUTH })].map(([key, { organization, connectedBy }]) =>
      ({ sentryInstallation: key.slice(AUTH.length), organization, connectedBy }));
  }

  /**
   * A token to read with. `userId`, when given, must be who connected. `rejected` is a token Sentry
   * refused, which is replaced even when it looks valid.
   */
  async token(sentryInstallation: string, userId: number | null, rejected: string | null): Promise<SentryToken> {
    const auth = await this.get(sentryInstallation);
    if (!auth) return { state: 'gone' };
    if (userId !== null && auth.connectedBy.id !== userId) return { state: 'not-yours' };
    const running = this.refreshing.get(sentryInstallation);
    if (running) return running;
    if (auth.token !== rejected && Date.parse(auth.expiresAt) - Date.now() >= MARGIN_MS) return usable(auth);
    const refresh = this.refresh(sentryInstallation, auth.token, rejected)
      .finally(() => this.refreshing.delete(sentryInstallation));
    this.refreshing.set(sentryInstallation, refresh);
    return refresh;
  }

  private async refresh(sentryInstallation: string, stale: string, rejected: string | null): Promise<SentryToken> {
    const { SENTRY_INTEGRATION_CLIENT_ID: clientId, SENTRY_INTEGRATION_CLIENT_SECRET: clientSecret } = this.env;
    const answer = clientId && clientSecret ? await newSentryToken({ clientId, clientSecret }, sentryInstallation) : null;
    // Read again: the connection may have been removed while Sentry was asked.
    const auth = await this.get(sentryInstallation);
    if (!auth) return { state: 'gone' };
    if (auth.token !== stale) return usable(auth);
    if (!answer?.ok) {
      const stillValid = stale !== rejected && Date.parse(auth.expiresAt) > Date.now();
      return stillValid ? usable(auth) : { state: 'failed' };
    }
    const renewed = { ...auth, ...answer.data };
    await this.put(sentryInstallation, renewed);
    return usable(renewed);
  }

  private async entries(): Promise<[string, RepositoryEntry][]> {
    return [...await this.storage.list<RepositoryEntry>({ prefix: 'repo:' })];
  }

  /** Whether `userId` may file the project of this connection into the repository. */
  async choice(sentryInstallation: string, userId: number, repositoryId: number, projectId: string): Promise<SentryChoice> {
    const auth = await this.get(sentryInstallation);
    if (!auth) return 'gone';
    if (auth.connectedBy.id !== userId) return 'not-yours';
    const taken = (await this.entries()).some(([key, entry]) => {
      const section = sectionOf(entry);
      return key !== `repo:${repositoryId}`
        && section?.sentryInstallation === sentryInstallation && section.projectId === projectId;
    });
    return taken ? 'taken' : 'saved';
  }

  /** The repository a project of this connection files into. */
  async target(sentryInstallation: string, projectId: string): Promise<SentryTarget | null> {
    if (!await this.get(sentryInstallation)) return null;
    for (const [key, entry] of await this.entries()) {
      const connection = sectionOf(entry);
      if (connection?.sentryInstallation === sentryInstallation && connection.projectId === projectId) {
        return { repositoryId: Number(key.slice('repo:'.length)), fullName: entry.fullName, connection };
      }
    }
    return null;
  }

  /**
   * Deletes a connection and every section that uses it; false when there is none, or, with
   * `userId`, when someone else connected it.
   */
  async remove(sentryInstallation: string, userId: number | null): Promise<boolean> {
    const auth = await this.get(sentryInstallation);
    if (!auth || (userId !== null && auth.connectedBy.id !== userId)) return false;
    await this.storage.delete([sentryAuthKey(sentryInstallation)]);
    for (const [key, entry] of await this.entries()) {
      if (sectionOf(entry)?.sentryInstallation !== sentryInstallation) continue;
      const sections = Object.fromEntries(Object.entries(entry.sections).filter(([name]) => name !== 'sentry'));
      if (Object.keys(sections).length) await this.storage.put({ [key]: { ...entry, sections } satisfies RepositoryEntry });
      else await this.storage.delete([key]);
    }
    return true;
  }

  /** The Sentry installations whose index entry a removal of the whole App installation deletes. */
  async indexed(): Promise<string[]> {
    const ids = new Set<string>();
    for (const prefix of [AUTH, LEFT]) {
      for (const key of (await this.storage.list({ prefix })).keys()) ids.add(key.slice(prefix.length));
    }
    return [...ids];
  }

  /**
   * Marks the index entries a removal could not delete, so that a redelivery finds them, and
   * returns the keys of everything else: the connections with their tokens go either way.
   */
  async leave(dropped: string[]): Promise<{ keys: string[]; kept: number }> {
    const ids = await this.indexed();
    const left = ids.filter((id) => !dropped.includes(id));
    if (left.length) await this.storage.put(Object.fromEntries(left.map((id) => [`${LEFT}${id}`, true])));
    const keys = ids.map(sentryAuthKey);
    keys.push(...ids.filter((id) => dropped.includes(id)).map((id) => `${LEFT}${id}`));
    return { keys, kept: left.length };
  }
}
