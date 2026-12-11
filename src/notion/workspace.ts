/*
 * The page index of one Notion workspace, one SQLite-backed Durable Object per workspace. An event
 * names only a workspace and a page, so this is what leads it to the repositories mapped to the
 * page. An entry holds ids only and is a claim: every use checks it against the repository's own
 * section (`notion-target`).
 *
 * The object also keeps each received event until it has started a filing job for every entry of
 * its page, at most `MAX_HANDOFFS` in one alarm.
 */
import type { JobNamespace } from '../index.ts';
import type { WorkerEvent } from '../proposal/payload.ts';
import type { PageKey, Store } from '../settings/store.ts';
import { MAX_HANDOFFS } from './budget.ts';

/** An accepted page event: ids and times only. */
export type PageEvent = {
  id: string;
  pageId: string;
  /** Normalized to ISO-8601 UTC. */
  timestamp: string;
  type: string;
  blockIds: string[];
};

/** What the filing job of a Notion page event is started with. */
export type NotionSyncInput = {
  /** Absent for Notion, so that a job record stored without it still reads as one. */
  source?: undefined;
  workspaceId: string;
  pageId: string;
  installationId: number;
  repositoryId: number;
  event: PageEvent;
};

/** What the filing job of a Worker Proposal version is started with. */
export type WorkerSyncInput = {
  source: 'worker';
  installationId: number;
  repositoryId: number;
  event: WorkerEvent;
};

/** What a filing job is started with. It holds no credential. */
export type SpecSyncInput = NotionSyncInput | WorkerSyncInput;

type Pending = { workspaceId: string; event: PageEvent; after: string | null };

export type WorkspaceStorage = {
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T>(options: { prefix: string; startAfter?: string; limit?: number }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
};

type Command =
  | { command: 'put-page'; entries: PageKey[] }
  | { command: 'list-page'; pageId: string; limit: number }
  | { command: 'drop'; entries: PageKey[] }
  | { command: 'dispatch'; workspaceId: string; event: PageEvent };

/** The most keys one storage call takes. */
const MAX_KEYS = 128;

const pagePrefix = (pageId: string) => `page:${pageId}:`;
const pageKey = ({ pageId, installationId, repositoryId }: PageKey) => `${pagePrefix(pageId)}${installationId}:${repositoryId}`;
const pendingKey = (eventId: string) => `pending:${eventId}`;

function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += MAX_KEYS) out.push(items.slice(at, at + MAX_KEYS));
  return out;
}

export class NotionWorkspace {
  private readonly storage: WorkspaceStorage;
  private readonly env: { SPEC_SYNC_JOB?: JobNamespace };

  constructor(state: { storage: WorkspaceStorage }, env: { SPEC_SYNC_JOB?: JobNamespace }) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    return Response.json(await this.run(await request.json() as Command));
  }

  private async run(command: Command): Promise<unknown> {
    switch (command.command) {
      case 'put-page':
        for (const batch of batches(command.entries)) {
          await this.storage.put(Object.fromEntries(batch.map((entry) => {
            const { installationId, repositoryId } = entry;
            return [pageKey(entry), { installationId, repositoryId }];
          })));
        }
        return null;
      case 'list-page':
        return [...(await this.storage.list<{ installationId: number; repositoryId: number }>(
          { prefix: pagePrefix(command.pageId), limit: command.limit },
        )).values()];
      case 'drop':
        for (const batch of batches(command.entries.map(pageKey))) await this.storage.delete(batch);
        return null;
      case 'dispatch':
        return this.dispatch(command.workspaceId, command.event);
    }
  }

  /** Records the event once, however often it is delivered, and wakes the fan-out. */
  private async dispatch(workspaceId: string, event: PageEvent): Promise<null> {
    const key = pendingKey(event.id);
    if (!(await this.storage.get([key])).has(key)) {
      await this.storage.put({ [key]: { workspaceId, event, after: null } satisfies Pending });
    }
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return null;
  }

  /** Starts the jobs of the oldest event's next entries. A failure is thrown, so the alarm is retried. */
  async alarm(): Promise<void> {
    const waiting = [...await this.storage.list<Pending>({ prefix: 'pending:' })];
    const [oldest] = waiting.sort(([, a], [, b]) => Date.parse(a.event.timestamp) - Date.parse(b.event.timestamp));
    if (!oldest) return;
    const [key, pending] = oldest;
    const { workspaceId, event, after } = pending;
    const entries = [...await this.storage.list<{ installationId: number; repositoryId: number }>(
      { prefix: pagePrefix(event.pageId), limit: MAX_HANDOFFS, ...(after ? { startAfter: after } : {}) },
    )];
    for (const [, entry] of entries) await this.handOff({ workspaceId, pageId: event.pageId, ...entry, event });
    const more = entries.length === MAX_HANDOFFS;
    if (more) await this.storage.put({ [key]: { ...pending, after: (entries.at(-1) as [string, unknown])[0] } satisfies Pending });
    else await this.storage.delete([key]);
    if (more || waiting.length > 1) await this.storage.setAlarm(Date.now());
  }

  private async handOff(input: NotionSyncInput): Promise<void> {
    const jobs = this.env.SPEC_SYNC_JOB;
    if (!jobs) throw new Error('the SPEC_SYNC_JOB binding is missing');
    const { workspaceId, installationId, repositoryId, event } = input;
    const job = jobs.get(jobs.idFromName(`${workspaceId}#${event.id}#${installationId}#${repositoryId}`));
    const answer = await job.fetch(new Request('https://spec-sync-job/', { method: 'POST', body: JSON.stringify(input) }));
    if (!answer.ok) throw new Error('a filing job could not be started');
  }
}

/** Sends one command to the object of `workspaceId`. Throws on any failure. */
async function send<T>(workspaceId: string, { objects, budget }: Store, command: Command): Promise<T> {
  if (!budget.takeObject()) throw new Error('the request budget has no object call left');
  const stub = objects.get(objects.idFromName(workspaceId));
  const answer = await stub.fetch(new Request('https://notion-workspace/', { method: 'POST', body: JSON.stringify(command) }));
  if (!answer.ok) throw new Error('the workspace object failed');
  return await answer.json() as T;
}

export const putPages = (store: Store, workspaceId: string, entries: PageKey[]) =>
  send<null>(workspaceId, store, { command: 'put-page', entries });

export const listPage = (store: Store, workspaceId: string, pageId: string, limit: number) =>
  send<{ installationId: number; repositoryId: number }[]>(workspaceId, store, { command: 'list-page', pageId, limit });

export const dropPages = (store: Store, workspaceId: string, entries: PageKey[]) =>
  send<null>(workspaceId, store, { command: 'drop', entries });

export const dispatchEvent = (store: Store, workspaceId: string, event: PageEvent) =>
  send<null>(workspaceId, store, { command: 'dispatch', workspaceId, event });
