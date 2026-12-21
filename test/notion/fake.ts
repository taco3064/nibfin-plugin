/*
 * The setup the spec sync tests share: the installation, workspace and job objects in memory, and a
 * fake GitHub and Notion behind `fetch`.
 */
import { createHmac } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mock, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { SpecSyncJob, type SpecSyncStorage } from '../../src/notion/job.ts';
import { NotionWorkspace, type WorkspaceStorage } from '../../src/notion/workspace.ts';
import { putNotionAuth, putNotionSection, type NotionAuth, type NotionSection } from '../../src/settings/store.ts';
import { FakeGate } from '../filing/fake.ts';
import { APP_TOKEN, environment, FakeGitHub, MemoryObjects, MemoryStorage } from '../settings/fake.ts';

export const PAGE = '40006b644a2080dab1a8c2e562f95373';
export const OTHER_PAGE = '11111111222233334444555555555555';
export const WS = 'workspace-1';
export const EVENTS_SECRET = 'secret_public-events';
export const NOTION_SECRET = 'test-notion-client-secret';
export const TIME = '2026-11-27T01:00:00.000Z';

export const blockId = (n: number) => `${String(n).padStart(8, '0')}-0000-0000-0000-000000000000`;

export class PagedStorage extends MemoryStorage {
  alarm: number | null = null;

  override async list<T>({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit?: number }) {
    const found = [...(await super.list<T>({ prefix }))]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .filter(([key]) => startAfter === undefined || key > startAfter);
    return new Map(found.slice(0, limit));
  }

  async getAlarm() {
    return this.alarm;
  }

  async setAlarm(time: number) {
    this.alarm = time;
  }
}

/** The job storage takes one key where the others take a list. */
export class JobMemory extends PagedStorage {
  override async get<T>(key: unknown): Promise<T & Map<string, T>> {
    const value = this.data.get(key as string);
    return (value === undefined ? undefined : structuredClone(value)) as T & Map<string, T>;
  }

  override async deleteAll() {
    this.data.clear();
    this.alarm = null;
  }
}

/** Which of two concurrent requests a call belongs to, for the interleaving tests. */
export const actor = new AsyncLocalStorage<string>();

export class Namespace<S extends PagedStorage> {
  storages = new Map<string, S>();
  commands: string[] = [];
  failing = new Set<string>();
  before: (name: string, command: string) => Promise<void> = async () => {};

  private readonly create: () => S;
  private readonly serve: (storage: S, request: Request) => Promise<Response>;

  constructor(create: () => S, serve: (storage: S, request: Request) => Promise<Response>) {
    this.create = create;
    this.serve = serve;
  }

  storage(name: string): S {
    let storage = this.storages.get(name);
    if (!storage) this.storages.set(name, storage = this.create());
    return storage;
  }

  idFromName(name: string) {
    return { name };
  }

  get(id: object) {
    const { name } = id as { name: string };
    return {
      fetch: async (request: Request) => {
        const { command = 'start' } = await request.clone().json() as { command?: string };
        await this.before(name, command);
        this.commands.push(command);
        if (this.failing.has(command)) return new Response('failed', { status: 500 });
        return this.serve(this.storage(name), request);
      },
    };
  }
}

type FakeBlock = {
  type?: string;
  text?: string;
  parent?: { type: string; page_id?: string; block_id?: string };
  in_trash?: boolean;
};

export const blockOf = (id: string, { type = 'paragraph', text = '', parent, in_trash }: FakeBlock) => ({
  id,
  type,
  parent: parent ?? { type: 'page_id', page_id: PAGE },
  in_trash,
  [type]: { rich_text: [{ plain_text: text }] },
});

export class World {
  readonly github = new FakeGitHub();
  readonly gate = new FakeGate();
  readonly objects = new MemoryObjects();
  readonly workspaces: Namespace<PagedStorage>;
  readonly jobs: Namespace<JobMemory>;
  readonly env: Env;
  readonly output: Mock<typeof console.log>;
  /** Every fetch, as `METHOD url`, with its hostname and Authorization header. */
  calls: { call: string; hostname: string; auth: string; body: string }[] = [];
  /** Blocks of the pages by id, and the first level of each page. */
  blocks = new Map<string, ReturnType<typeof blockOf>>();
  children = new Map<string, ReturnType<typeof blockOf>[]>();
  pageSize = 100;
  /** Answers that replace the default ones, by `METHOD path` (without the query). */
  answers = new Map<string, (call: { auth: string; body: string }) => Response>();
  /** Notion access tokens that are accepted. */
  tokens = new Set<string>(['access-alice', 'access-bob']);

  constructor() {
    mock.restoreAll();
    this.output = mock.method(console, 'log', () => {});
    this.workspaces = new Namespace(() => new PagedStorage(), (storage, request) =>
      new NotionWorkspace({ storage: storage as unknown as WorkspaceStorage }, this.env).fetch(request));
    this.jobs = new Namespace(() => new JobMemory(), (storage, request) => this.job(storage).fetch(request));
    this.env = environment(this.objects, {
      NOTION_CLIENT_ID: 'notion-client',
      NOTION_CLIENT_SECRET: NOTION_SECRET,
      NOTION_EVENTS_VERIFICATION_TOKEN: EVENTS_SECRET,
      NOTION_WORKSPACES: this.workspaces,
      SPEC_SYNC_JOB: this.jobs,
    });
    this.github.add(1, 'Acme', [10, 'one'], [11, 'two'], [12, 'readonly', false]);
    this.github.add(2, 'beta', [20, 'one']);
    this.install();
  }

  job(storage: JobMemory): SpecSyncJob {
    return new SpecSyncJob({ storage: storage as unknown as SpecSyncStorage }, this.env);
  }

  private install() {
    this.github.install();
    const github = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { host, hostname, pathname, search, searchParams } = new URL(url);
      const method = init.method as string;
      const auth = new Headers(init.headers).get('Authorization') ?? '';
      const body = init.body === undefined ? '' : String(init.body);
      this.calls.push({ call: `${method} ${host}${pathname}`, hostname, auth, body });
      const replaced = this.answers.get(`${method} ${pathname}`);
      if (replaced) return replaced({ auth, body });
      if (host === 'api.notion.com') return this.notion(method, pathname, searchParams, auth, body);
      if (/^\/repos\/[^/]+\/[^/]+\/(issues|assignees)/.test(pathname)) {
        try {
          const { data } = await this.gate.rest(method, pathname + search, body ? JSON.parse(body) : undefined);
          return Response.json(data);
        } catch {
          return Response.json({}, { status: 404 });
        }
      }
      return github(url, init);
    });
  }

  private notion(method: string, path: string, query: URLSearchParams, auth: string, body: string): Response {
    if (path === '/v1/oauth/token') {
      const grant = JSON.parse(body) as { grant_type: string };
      if (grant.grant_type === 'authorization_code') {
        return Response.json({
          access_token: 'access-alice',
          refresh_token: 'refresh-alice',
          bot_id: 'bot-1',
          workspace_id: WS,
          workspace_name: 'Team <wiki>',
        });
      }
      this.tokens.add('access-new');
      return Response.json({ access_token: 'access-new', refresh_token: 'refresh-new' });
    }
    if (path === '/v1/oauth/revoke') return Response.json({});
    if (!this.tokens.has(auth.replace('Bearer ', ''))) return Response.json({ message: 'unauthorized' }, { status: 401 });
    const children = /^\/v1\/blocks\/([^/]+)\/children$/.exec(path);
    if (children && method === 'GET') {
      const all = this.children.get(children[1] as string) ?? [];
      const size = Math.min(this.pageSize, Number(query.get('page_size')));
      const from = Number(query.get('start_cursor') ?? 0);
      const more = from + size < all.length;
      return Response.json({ results: all.slice(from, from + size), has_more: more, next_cursor: more ? String(from + size) : null });
    }
    const block = this.blocks.get((/^\/v1\/blocks\/([^/]+)$/.exec(path)?.[1]) ?? '');
    return block ? Response.json(block) : Response.json({ message: 'not found' }, { status: 404 });
  }

  /** Puts a block on the page: in the block map and, when its parent is the page, on its first level. */
  block(n: number, block: FakeBlock) {
    const value = blockOf(blockId(n), block);
    this.blocks.set(blockId(n).replaceAll('-', ''), value);
    if (value.parent.type === 'page_id') this.children.set(PAGE, [...(this.children.get(PAGE) ?? []), value]);
    return value;
  }

  async connect(installation: number, over: Partial<NotionAuth> = {}): Promise<void> {
    await putNotionAuth(installation, this.objects.store(), auth(over));
  }

  /** A saved mapping with its index entry, as a save leaves them. */
  async map(installation: number, id: number, fullName: string, over: Partial<NotionSection> = {}): Promise<void> {
    const value = section(over);
    const written = await putNotionSection(installation, this.objects.store(), { id, fullName }, value);
    if (!written.ok) throw new Error('connect first');
    this.index(value.pageId, installation, id, value.workspaceId);
  }

  index(pageId: string, installationId: number, repositoryId: number, workspaceId = WS) {
    this.workspaces.storage(workspaceId).data.set(`page:${pageId}:${installationId}:${repositoryId}`, { installationId, repositoryId });
  }

  /** The index entries of a workspace. */
  entries(workspaceId = WS): string[] {
    return [...this.workspaces.storage(workspaceId).data.keys()].filter((key) => key.startsWith('page:')).sort();
  }

  /** Sends a signed event to the public route. */
  async event(over: Record<string, unknown> = {}, blocks: number[] = []): Promise<Response> {
    const body = JSON.stringify({
      id: 'evt-1',
      timestamp: TIME,
      type: 'page.content_updated',
      workspace_id: WS,
      entity: { id: PAGE, type: 'page' },
      data: { updated_blocks: blocks.map((n) => ({ id: blockId(n), type: 'block' })) },
      ...over,
    });
    return this.post('/notion/events', body, EVENTS_SECRET);
  }

  async post(path: string, body: string, secret: string): Promise<Response> {
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const pending: Promise<unknown>[] = [];
    const request = new Request(`https://plus.example${path}`, { method: 'POST', headers: { 'X-Notion-Signature': signature }, body });
    const response = await worker.fetch(request, this.env, { waitUntil: (promise) => void pending.push(promise) });
    await Promise.all(pending);
    return response;
  }

  /** Runs one alarm of a workspace object. */
  fanOut(storage: PagedStorage): Promise<void> {
    storage.alarm = null;
    return new NotionWorkspace({ storage: storage as unknown as WorkspaceStorage }, this.env).alarm();
  }

  /** The subrequests so far: fetches and object calls. */
  subrequests(): number {
    return this.calls.length + this.objects.sent.length + this.workspaces.commands.length;
  }

  /** Runs one alarm of a job and returns the subrequests it made. A thrown step leaves the alarm set. */
  async step(storage: JobMemory): Promise<number> {
    const before = this.subrequests();
    storage.alarm = null;
    try {
      await this.job(storage).alarm();
    } catch {
      storage.alarm = Date.now();
    }
    return this.subrequests() - before;
  }

  /** Runs alarms until none is set; returns the subrequests of each job step. */
  async run(): Promise<number[]> {
    const steps: number[] = [];
    for (let busy = true; busy;) {
      busy = false;
      for (const storage of [...this.workspaces.storages.values()]) {
        if (storage.alarm === null) continue;
        busy = true;
        await this.fanOut(storage);
      }
      for (const storage of [...this.jobs.storages.values()]) {
        if (storage.alarm === null) continue;
        busy = true;
        steps.push(await this.step(storage));
      }
    }
    return steps;
  }

  lines(): string {
    return this.output.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  }

  reasons(): string[] {
    return this.output.mock.calls.map((call) => (JSON.parse(String(call.arguments[0])) as { reason: string }).reason);
  }

  /** The bearer of GitHub writes into `repository`. */
  githubWrites(repository: string) {
    return this.calls.filter((c) => c.call.startsWith(`POST api.github.com/repos/${repository}/issues`) && c.auth === `Bearer ${APP_TOKEN}`);
  }
}

export const auth = (over: Partial<NotionAuth> = {}): NotionAuth => ({
  workspaceId: WS,
  workspaceName: 'Team',
  botId: 'bot-1',
  accessToken: 'access-alice',
  refreshToken: 'refresh-alice',
  authorizedBy: { id: 5, login: 'alice' },
  authorizedAt: TIME,
  ...over,
});

export const section = (over: Partial<NotionSection> = {}): NotionSection => ({
  workspaceId: WS,
  botId: 'bot-1',
  pageId: PAGE,
  setBy: { id: 5, login: 'alice' },
  setAt: TIME,
  ...over,
});
