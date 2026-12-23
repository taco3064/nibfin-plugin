/*
 * The setup the matching tests share: the matching object over in-memory storage, the release
 * object's sequence, the installations' check jobs as a recorder, and a fake GitHub that lists
 * installations and their repositories behind `fetch`.
 */
import { mock, type Mock } from 'node:test';

import type { Env } from '../../src/index.ts';
import { LanguageMatch } from '../../src/languages/match.ts';
import { UpgradeMatch } from '../../src/upgrades/match.ts';
import type { JobStorage } from '../../src/filing/job.ts';
import { putSection } from '../../src/settings/store.ts';
import { JobMemory } from '../notion/fake.ts';
import { environment, MemoryObjects } from '../settings/fake.ts';

export type FakeRepo = { id: number; full_name: string; archived?: boolean; owner?: unknown };
export type FakeInstallation = { id: number; suspended_at?: string | null; repos: FakeRepo[]; gone?: boolean };

export const SETTER = { id: 5, login: 'alice' };

export class Match {
  readonly storage = new JobMemory();
  readonly objects = new MemoryObjects();
  readonly env: Env;
  readonly output: Mock<typeof console.log>;
  object: LanguageMatch;
  /** The function matched. */
  readonly kind: 'language' | 'language-upgrade';
  /** The paths the release object was asked for. */
  paths: string[] = [];
  sequence: number | null = 1;
  installations: FakeInstallation[] = [];
  /** The wakes the check jobs received, as `<installation> <repository ids>`. */
  wakes: { installation: number; ids: number[]; body: unknown }[] = [];
  failingWakes = new Set<number>();
  /** Runs before a wake is answered, and before a GitHub call, to place another request in between. */
  beforeWake: (installation: number, ids: number[]) => Promise<void> = async () => {};
  beforeGithub: (route: string) => Promise<void> = async () => {};
  failing = new Set<string>();
  calls: string[] = [];

  constructor(kind: 'language' | 'language-upgrade' = 'language') {
    this.kind = kind;
    this.output = mock.method(console, 'log', () => {});
    const jobs = {
      idFromName: (name: string) => ({ name }),
      get: (id: object) => ({
        fetch: async (request: Request) => {
          const installation = Number((id as { name: string }).name.split(':')[1]);
          const body = await request.json() as { repositories: { id: number }[] };
          const ids = body.repositories.map(({ id: repository }) => repository);
          this.calls.push(`wake ${installation}`);
          await this.beforeWake(installation, ids);
          if (this.failingWakes.has(installation)) return new Response('failed', { status: 500 });
          this.wakes.push({ installation, ids, body });
          return new Response('accepted', { status: 202 });
        },
      }),
    };
    const releases = {
      idFromName: (name: string) => ({ name }),
      get: () => ({
        fetch: async (request: Request) => (this.paths.push(new URL(request.url).pathname), this.sequence === null ? new Response('failed', { status: 500 }) : Response.json({ sequence: this.sequence })),
      }),
    };
    this.env = environment(this.objects, kind === 'language' ? { LANGUAGE_JOB: jobs, LANGUAGE_RELEASES: releases } : { UPGRADE_JOB: jobs, LANGUAGE_RELEASES: releases });
    this.object = this.build();
    mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => this.github(url, init));
  }

  private build(): LanguageMatch {
    const state = { storage: this.storage as unknown as JobStorage };
    return this.kind === 'language' ? new LanguageMatch(state, this.env) : new UpgradeMatch(state, this.env);
  }

  private async github(url: string, init: RequestInit): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    const route = `${init.method ?? 'GET'} ${pathname}`;
    this.calls.push(route);
    await this.beforeGithub(route);
    if (this.failing.has(route)) return new Response('failed', { status: 500 });
    const page = Number(searchParams.get('page'));
    const slice = <T>(items: T[]) => items.slice((page - 1) * 100, page * 100);
    if (route === 'GET /app/installations') {
      return Response.json(slice(this.installations).map(({ id, suspended_at: suspended }) => ({ id, suspended_at: suspended ?? null })));
    }
    const token = /^POST \/app\/installations\/(\d+)\/access_tokens$/.exec(route);
    if (token) {
      const found = this.installations.find(({ id }) => id === Number(token[1]));
      return found && !found.gone ? Response.json({ token: `token-${token[1]}` }, { status: 201 }) : Response.json({}, { status: 404 });
    }
    if (route === 'GET /installation/repositories') {
      const found = this.installations.find(({ id }) => `Bearer token-${id}` === new Headers(init.headers).get('Authorization'));
      return Response.json({ total_count: found?.repos.length ?? 0, repositories: slice(found?.repos ?? []) });
    }
    throw new Error(`unexpected call: ${route}`);
  }

  /** Turns the function on for the repositories. */
  async enable(installation: number, ...repos: FakeRepo[]): Promise<void> {
    for (const repo of repos) {
      await putSection(installation, this.objects.store(), { id: repo.id, fullName: repo.full_name }, this.kind, { setBy: SETTER, setAt: '2026-12-10T00:00:00.000Z' });
    }
  }

  async send(path: string, body: unknown = {}): Promise<Response> {
    return this.object.fetch(new Request(`https://match.internal/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  }

  poke = () => this.send('poke');
  pending = (installationId: number, repositories: number[]) => this.send('pending', { installationId, repositories });
  drop = (installationId: number, scope: number[] | 'all') => this.send('drop', { installationId, scope });

  /** Runs the alarms until none is set, a throw retried as the platform would. Returns the alarms run. */
  async drain(limit = 60): Promise<number> {
    let runs = 0;
    while (this.storage.alarm !== null && runs < limit) {
      runs += 1;
      this.storage.alarm = null;
      try {
        await this.object.alarm();
      } catch {
        this.storage.alarm = Date.now();
      }
    }
    return runs;
  }

  /** A fresh object over the same storage, as after the instance was evicted. */
  restart(): void {
    this.object = this.build();
  }

  get<T>(key: string): T | undefined {
    return this.storage.data.get(key) as T | undefined;
  }

  keys(prefix = ''): string[] {
    return [...this.storage.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  reasons(): string[] {
    return this.output.mock.calls.map((call) => (JSON.parse(String(call.arguments[0])) as { reason: string }).reason);
  }
}

export const repo = (id: number, archived = false): FakeRepo => ({ id, full_name: `Acme/r${id}`, ...(archived ? { archived } : {}) });
