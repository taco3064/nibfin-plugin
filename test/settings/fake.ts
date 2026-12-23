/* In-memory installation objects, and a fake GitHub behind `fetch`, for the settings tests. */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { sealSession, SESSION_COOKIE, type Session } from '../../src/session/cookie.ts';
import { Budget } from '../../src/settings/budget.ts';
import type { AppEnv } from '../../src/sentry/integration.ts';
import { SentryInstallation } from '../../src/sentry/installation.ts';
import { PlusInstallation, type Mapping, type ObjectStorage, type Store } from '../../src/settings/store.ts';

export const ORIGIN = 'https://plus.example';
export const CLIENT_SECRET = 'test-client-secret';
export const USER_TOKEN = 'test-user-token';
export const APP_TOKEN = 'test-installation-token';

export const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** Storage with the real limit of 128 keys a call. */
export class MemoryStorage implements ObjectStorage {
  data = new Map<string, unknown>();
  /** When the object was last set to wake, if it was. */
  alarm: number | null = null;

  async get<T>(keys: string[]) {
    assert.ok(keys.length <= 128);
    return new Map(keys.filter((key) => this.data.has(key)).map((key) => [key, structuredClone(this.data.get(key)) as T]));
  }

  async put(entries: Record<string, unknown>) {
    for (const [key, value] of Object.entries(entries)) this.data.set(key, structuredClone(value));
  }

  async delete(keys: string[]) {
    assert.ok(keys.length <= 128);
    return keys.filter((key) => this.data.delete(key)).length;
  }

  async list<T>({ prefix }: { prefix: string }) {
    return new Map([...this.data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value) as T]));
  }

  async deleteAll() {
    this.data.clear();
    this.alarm = null;
  }

  async setAlarm(time: number) {
    this.alarm = time;
  }
}

type Sent = { id: number; command: string };

/** The index objects of the Sentry public integration, one per Sentry installation id. */
export class MemoryIndex {
  storages = new Map<string, MemoryStorage>();
  /** Commands that fail. */
  failing = new Set<string>();

  storage(name: string): MemoryStorage {
    let storage = this.storages.get(name);
    if (!storage) this.storages.set(name, storage = new MemoryStorage());
    return storage;
  }

  /** The App installation the entry of `name` leads to. */
  entry(name: string): unknown {
    return this.storage(name).data.get('installation');
  }

  idFromName(name: string) {
    return { name };
  }

  get(id: object) {
    const { name } = id as { name: string };
    return {
      fetch: async (request: Request) => {
        const { command } = await request.clone().json() as { command: string };
        if (this.failing.has(command)) return new Response('failed', { status: 500 });
        return new SentryInstallation({ storage: this.storage(name) }).fetch(request);
      },
    };
  }
}

export class MemoryObjects {
  storages = new Map<number, MemoryStorage>();
  sent: Sent[] = [];
  /** What the objects are constructed with. */
  env: AppEnv & Pick<Env, 'ALERT_JOB'> = {};
  /** One instance per installation, as the runtime keeps it while requests overlap. */
  private readonly instances = new Map<number, PlusInstallation>();
  /** Commands that fail, as `<installation> <command>`; `*` matches any installation. */
  failing = new Set<string>();
  /** Runs before a command reaches its object, to place another request between two commands. */
  before: (id: number, command: string) => Promise<void> = async () => {};

  storage(id: number): MemoryStorage {
    let storage = this.storages.get(id);
    if (!storage) this.storages.set(id, storage = new MemoryStorage());
    return storage;
  }

  keys(id: number): string[] {
    return [...this.storage(id).data.keys()].sort();
  }

  idFromName(name: string) {
    return { name };
  }

  get(id: object) {
    const installation = Number((id as { name: string }).name);
    return {
      fetch: async (request: Request) => {
        const { command } = await request.clone().json() as { command: string };
        await this.before(installation, command);
        this.sent.push({ id: installation, command });
        if (this.failing.has(`${installation} ${command}`) || this.failing.has(`* ${command}`)) {
          return new Response('failed', { status: 500 });
        }
        return this.instance(installation).fetch(request);
      },
    };
  }

  /** Runs the alarm of the installation's object. */
  async alarm(installation = 1): Promise<void> {
    await this.instance(installation).alarm();
  }

  private instance(installation: number): PlusInstallation {
    let instance = this.instances.get(installation);
    if (!instance) this.instances.set(installation, instance = new PlusInstallation({ storage: this.storage(installation) }, this.env));
    return instance;
  }

  /** A store with an unlimited budget, to arrange and inspect data. */
  store(): Store {
    return { objects: this, budget: new Budget(1000, 1000) };
  }
}

export const mapping = (
  source: [number, number, string],
  target: [number, number, string],
  name: Mapping['function'] = 'retest',
): Mapping => ({
  function: name,
  source: { installationId: source[0], repositoryId: source[1], fullName: source[2] },
  target: { installationId: target[0], repositoryId: target[1], fullName: target[2] },
  setBy: { id: 5, login: 'alice' },
  setAt: '2026-12-10T00:00:00.000Z',
});

export const environment = (objects: MemoryObjects, over: Partial<Env> = {}): Env => ({
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: privateKey,
  GITHUB_APP_CLIENT_ID: 'client-id',
  GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
  GITHUB_WEBHOOK_SECRET: 'hook-secret',
  INSTALLATIONS: objects,
  ...over,
});

export type FakeRepository = { id: number; full_name: string; admin: boolean };

/** What the signed-in user reaches, and which repositories each installation still holds. */
export class FakeGitHub {
  installations: { id: number; login: string; repositories: FakeRepository[] }[] = [];
  calls: { route: string; auth: string | null; body: string | null }[] = [];
  /** Answers that replace the default ones, by `METHOD path`. */
  answers = new Map<string, () => Response>();

  add(id: number, login: string, ...repositories: [number, string, boolean?][]) {
    this.installations.push({
      id,
      login,
      repositories: repositories.map(([repository, name, admin = true]) => ({ id: repository, full_name: `${login}/${name}`, admin })),
    });
  }

  install() {
    mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      // A read may leave the method out.
      const route = `${init.method ?? 'GET'} ${pathname}`;
      const body = init.body === undefined ? null : String(init.body);
      this.calls.push({ route, auth: new Headers(init.headers).get('Authorization'), body });
      const answer = this.answers.get(route);
      if (answer) return answer();
      return this.answer(route, Number(searchParams.get('page')), body);
    });
  }

  private answer(route: string, number: number, body: string | null): Response {
    const slice = <T>(items: T[]) => items.slice((number - 1) * 100, number * 100);
    if (route === 'GET /user/installations') {
      return Response.json({ installations: slice(this.installations.map(({ id, login }) => ({ id, account: { login } }))) });
    }
    let match = /^GET \/user\/installations\/(\d+)\/repositories$/.exec(route);
    if (match) {
      const found = this.installations.find((item) => item.id === Number(match?.[1]));
      return Response.json({
        repositories: slice(found?.repositories ?? []).map(({ admin, ...repository }) => ({ ...repository, permissions: { admin } })),
      });
    }
    match = /^POST \/app\/installations\/(\d+)\/access_tokens$/.exec(route);
    if (match) {
      const found = this.installations.find((item) => item.id === Number(match?.[1]));
      const ids = (JSON.parse(body as string) as { repository_ids: number[] }).repository_ids;
      const held = ids.every((id) => found?.repositories.some((repository) => repository.id === id));
      return held ? Response.json({ token: APP_TOKEN }, { status: 201 }) : Response.json({}, { status: 422 });
    }
    if (route.endsWith('/permission')) return Response.json({ permission: 'admin', user: { id: 5 } });
    throw new Error(`unexpected call: ${route}`);
  }
}

export const session = (over: Partial<Session> = {}): Session =>
  ({ userId: 5, login: 'alice', token: USER_TOKEN, exp: Date.now() + 60_000, ...over });

export const cookie = async (over: Partial<Session> = {}) =>
  `${SESSION_COOKIE}=${await sealSession(CLIENT_SECRET, session(over))}`;

type Options = { method?: string; cookie?: string; origin?: string | null; form?: Record<string, string> };

export async function send(env: Env, path: string, options: Options = {}): Promise<Response> {
  const { method = options.form ? 'POST' : 'GET', form } = options;
  const headers = new Headers();
  headers.set('Cookie', options.cookie ?? await cookie());
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  if (origin && method === 'POST') headers.set('Origin', origin);
  const request = new Request(`${ORIGIN}${path}`, { method, headers, body: form && new URLSearchParams(form).toString() });
  return worker.fetch(request, env, { waitUntil: () => {} });
}
