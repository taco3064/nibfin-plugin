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
import type { Budget } from './budget.ts';

export const FUNCTIONS = ['retest', 'filing', 'notion', 'proposal', 'sentry'] as const;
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

/** The `proposal` section of a repository: Worker Proposal sync is on, and who turned it on. */
export type ProposalSection = {
  setBy: { id: number; login: string };
  setAt: string;
};

/** The ids that name one entry of a Notion workspace's page index. */
export type PageKey = { pageId: string; installationId: number; repositoryId: number };

/** The repositories a removal covers; `all` when the whole installation is removed. */
export type Scope = number[] | 'all';

export type MappingDrop = { key: string; expectedTarget: { installationId: number; repositoryId: number } };

/** What a removal has to delete in one other installation. */
export type Cleanup = { links: string[]; mappings: MappingDrop[] };

export type Dropped = { deleted: number; kept: number };

/** What a removal has to delete elsewhere: in installations, and in the page index of workspaces. */
export type RemovalPlan = { installations: Record<number, Cleanup>; workspaces: Record<string, PageKey[]> };

export const mappingKey = (name: FunctionName, sourceRepositoryId: number) => `mapping:${name}:${sourceRepositoryId}`;

export const linkKey = (link: Link) =>
  `link:${link.targetRepositoryId}:${link.function}:${link.sourceInstallationId}:${link.sourceRepositoryId}`;

const repositoryKey = (id: number) => `repo:${id}`;

const notionAuthKey = ({ workspaceId, botId, userId }: NotionAuthKey) => `notion-auth:${workspaceId}:${botId}:${userId}`;

/** The connection a section is read with: always the setter's own. */
export const sectionAuthKey = ({ workspaceId, botId, setBy }: NotionSection): NotionAuthKey =>
  ({ workspaceId, botId, userId: setBy.id });

const summary = ({ workspaceId, workspaceName, botId, authorizedBy }: NotionAuth): NotionAuthSummary =>
  ({ workspaceId, workspaceName, botId, authorizedBy });

const notionSection = (entry: RepositoryEntry | undefined) => entry?.sections.notion as NotionSection | undefined;

type Command =
  | { command: 'get-repositories'; ids: number[] }
  | { command: 'put-section'; repositoryId: number; fullName: string; section: FunctionName; value: unknown }
  | { command: 'delete-section'; repositoryId: number; section: FunctionName }
  | { command: 'put-mapping'; mapping: Mapping }
  | { command: 'delete-mapping'; function: FunctionName; sourceRepositoryId: number }
  | { command: 'put-link'; link: Link }
  | { command: 'drop'; links: string[]; mappings: MappingDrop[] }
  | { command: 'plan-removal'; installationId: number; scope: Scope }
  | { command: 'finish-removal'; scope: Scope; done: number[]; workspaces: string[] }
  | { command: 'put-notion-auth'; auth: NotionAuth }
  | { command: 'list-notion-auths' }
  | { command: 'get-notion-auth'; key: NotionAuthKey }
  | { command: 'put-notion-section'; repositoryId: number; fullName: string; section: NotionSection }
  | { command: 'delete-notion-section'; repositoryId: number }
  | { command: 'notion-target'; repositoryId: number; workspaceId: string; pageId: string }
  | { command: 'swap-notion-token'; key: NotionAuthKey; usedRefreshToken: string | null; next: NotionTokens }
  | { command: 'plan-notion-revoke'; key: NotionAuthKey }
  | { command: 'finish-notion-revoke'; key: NotionAuthKey };

/** The most keys one storage call takes. */
const MAX_KEYS = 128;

/** The part of a Durable Object's storage the installation object uses. */
export type ObjectStorage = {
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
};

function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += MAX_KEYS) out.push(items.slice(at, at + MAX_KEYS));
  return out;
}

const covers = (scope: Scope, id: number) => scope === 'all' || scope.includes(id);

/** The durable object that holds one installation's data. */
export class PlusInstallation {
  private readonly storage: ObjectStorage;

  constructor(state: { storage: ObjectStorage }) {
    this.storage = state.storage;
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
        return this.putSection(command);
      case 'delete-section':
        return this.deleteSection(command.repositoryId, command.section);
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
        return this.finishRemoval(command.scope, command.done, command.workspaces);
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
    return { repositories, mappings };
  }

  private async putSection({ repositoryId, fullName, section, value }: Extract<Command, { command: 'put-section' }>) {
    const key = repositoryKey(repositoryId);
    const sections = { ...(await this.getOne<RepositoryEntry>(key))?.sections, [section]: value };
    await this.storage.put({ [key]: { fullName, sections } satisfies RepositoryEntry });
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
    await this.putSection({ command: 'put-section', repositoryId, fullName, section: 'notion', value: section });
    return { ok: true as const, previous };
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
    return { installations: plan, workspaces };
  }

  /**
   * Deletes this installation's data of the removed repositories. A mapping or link whose other
   * side lies in an installation not in `done`, and a repository whose Notion section names a
   * workspace not in `workspaces`, is kept, as the record of what is left to clean up; `kept` counts
   * them. Such a repository keeps its Notion section only. Removing the whole installation deletes its Notion connections whatever is kept.
   */
  private async finishRemoval(scope: Scope, done: number[], workspaces: string[]): Promise<{ kept: number }> {
    const keys: string[] = [];
    const pending = new Set((await this.notionSections(scope))
      .filter(([, section]) => !workspaces.includes(section.workspaceId))
      .map(([repositoryId]) => repositoryKey(repositoryId)));
    let kept = pending.size;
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
  send<{ repositories: Record<number, RepositoryEntry | undefined>; mappings: Mapping[] }>(
    installationId,
    store,
    { command: 'get-repositories', ids },
  );

export const putSection = (
  installationId: number,
  store: Store,
  repository: { id: number; fullName: string },
  section: FunctionName,
  value: unknown,
) => send<null>(installationId, store, {
  command: 'put-section',
  repositoryId: repository.id,
  fullName: repository.fullName,
  section,
  value,
});

export const deleteSection = (installationId: number, store: Store, repositoryId: number, section: FunctionName) =>
  send<null>(installationId, store, { command: 'delete-section', repositoryId, section });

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
) => send<{ kept: number }>(installationId, store, { command: 'finish-removal', scope, done, workspaces });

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
