/*
 * Using and ending a user's Notion connection: the calls with its access token, the refresh of that
 * token, the deletion of a revoked connection, and the dropping of page index entries.
 *
 * The index invariant: a section that names a page has that page's entry. A save writes its entry
 * again after its section, and every path that drops an entry reads the sections afterwards and
 * writes back what one of them still names, so that a concurrent save cannot lose its entry.
 */
import {
  finishNotionRevoke,
  getRepositories,
  planNotionRevoke,
  swapNotionToken,
  type NotionAuth,
  type NotionSection,
  type NotionUse,
  type PageKey,
  type Store,
} from '../settings/store.ts';
import { refreshGrant, type NotionClient, type NotionResult } from './api.ts';
import type { NotionCalls } from './budget.ts';
import { dropPages, putPages } from './workspace.ts';

/** The installation objects and the workspace objects, each with the invocation's budget. */
export type Stores = { installations: Store; workspaces: Store };

const authKey = ({ workspaceId, botId, authorizedBy }: NotionAuth) => ({ workspaceId, botId, userId: authorizedBy.id });

const pageKeys = (installationId: number, uses: NotionUse[]): PageKey[] =>
  uses.map(({ repositoryId, section }) => ({ pageId: section.pageId, installationId, repositoryId }));

/**
 * Writes back the dropped keys of one workspace that a current section of the installation still
 * names, such as one saved while they were dropped.
 */
export async function restorePages(
  stores: Stores,
  installationId: number,
  workspaceId: string,
  dropped: PageKey[],
): Promise<void> {
  if (!dropped.length) return;
  const ids = [...new Set(dropped.map((key) => key.repositoryId))];
  const { repositories } = await getRepositories(installationId, stores.installations, ids);
  const named = dropped.filter(({ pageId, repositoryId }) => {
    const section = repositories[repositoryId]?.sections.notion as NotionSection | undefined;
    return section?.workspaceId === workspaceId && section.pageId === pageId;
  });
  if (named.length) await putPages(stores.workspaces, workspaceId, named);
}

/** Drops index entries of one workspace and restores the ones still named. */
export async function dropAndRestore(
  stores: Stores,
  installationId: number,
  workspaceId: string,
  keys: PageKey[],
): Promise<void> {
  await dropPages(stores.workspaces, workspaceId, keys);
  await restorePages(stores, installationId, workspaceId, keys);
}

/**
 * Deletes a connection that was planned for revocation, with the mappings that use it and their
 * index entries.
 */
export async function revokeConnection(
  stores: Stores,
  installationId: number,
  auth: NotionAuth,
  uses: NotionUse[],
): Promise<void> {
  const { workspaceId } = auth;
  const planned = pageKeys(installationId, uses);
  if (planned.length) await dropPages(stores.workspaces, workspaceId, planned);
  const key = authKey(auth);
  await finishNotionRevoke(installationId, stores.installations, key);
  await restorePages(stores, installationId, workspaceId, planned);
}

/**
 * The calls of one invocation with one connection. On a 401 the token is refreshed once; a refresh
 * Notion refuses, while no one else has rotated the token meanwhile, means the connection was
 * revoked at Notion, and `revoked` then holds what has to be deleted.
 */
export class NotionConnection {
  revoked: { auth: NotionAuth; uses: NotionUse[] } | null = null;
  private auth: NotionAuth;
  private refreshed = false;
  private readonly options: {
    client: NotionClient | null;
    store: Store;
    installationId: number;
    calls: NotionCalls;
  };

  constructor(auth: NotionAuth, options: NotionConnection['options']) {
    this.auth = auth;
    this.options = options;
  }

  /** `call` with the access token; `status` null also when no Notion call is left. */
  async call<T>(call: (token: string) => Promise<NotionResult<T>>): Promise<NotionResult<T>> {
    const answer = await this.attempt(call);
    if (answer.ok || answer.status !== 401 || this.refreshed || this.revoked) return answer;
    this.refreshed = true;
    return await this.refresh() ? this.attempt(call) : answer;
  }

  private async attempt<T>(call: (token: string) => Promise<NotionResult<T>>): Promise<NotionResult<T>> {
    if (this.revoked || !this.options.calls.take()) return { ok: false, status: null };
    return call(this.auth.accessToken);
  }

  /** Whether there is a newer token to try. */
  private async refresh(): Promise<boolean> {
    const { client, store, installationId, calls } = this.options;
    const used = this.auth.refreshToken;
    const key = authKey(this.auth);
    // Without a refresh token there is nothing to try, which counts as a refusal.
    if (used !== null) {
      if (!client || !calls.take()) return false;
      const grant = await refreshGrant(client, used);
      if (grant.ok) {
        const stored = await swapNotionToken(installationId, store, key, used, grant.data);
        if (stored) this.auth = stored;
        return stored !== null;
      }
      if (grant.status !== 400 && grant.status !== 401) return false;
    }
    const { auth, uses } = await planNotionRevoke(installationId, store, key);
    if (!auth) return false;
    if (auth.refreshToken !== used) {
      this.auth = auth;
      return true;
    }
    this.revoked = { auth, uses };
    return false;
  }
}
