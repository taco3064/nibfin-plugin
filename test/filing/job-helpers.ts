/*
 * The setup the filing job tests share: a fake storage and GitHub, and a fresh job for each test.
 */

import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, type Mock } from 'node:test';

import { FilingJob, type JobInput, type JobStorage } from '../../src/filing/job.ts';
import type { FakeGate } from './fake.ts';
import { legMarker, runMarker } from './helpers.ts';
import { zipOf } from './zip-build.ts';

export const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

export const REPO = 'taco3064/nibfin-e2e';
export const RUN = 500;
export const TOKEN = 'job-test-installation-token';
export const SECRET_BODY = 'text-only-found-in-bodies';
const SINCE = '2026-11-27T09:00:00Z';
const DURING = '2026-11-27T09:05:00Z';
const UPLOADED = '2026-11-27T09:20:00Z';
export const UBUNTU = 'requests-ubuntu-24.04';

export const input = (over: Partial<JobInput> = {}): JobInput => ({
  repository: REPO,
  delivery: 'delivery-1',
  run: { id: RUN, attempt: 1, since: SINCE, url: 'https://run.example', title: 'e2e · manual' },
  assignee: 'taco3064',
  mode: 'write',
  ...over,
});

/** A Durable Object's storage and alarm in memory. */
export class FakeStorage implements JobStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  alarms: number[] = [];
  /** Sizes of the values of every put, to check what is written. */
  puts: string[][] = [];
  deletes: string[][] = [];

  async get<T>(key: string) {
    const value = this.data.get(key);
    return value === undefined ? undefined : structuredClone(value) as T;
  }

  async put(entries: Record<string, unknown>) {
    this.puts.push(Object.keys(entries));
    for (const [key, value] of Object.entries(entries)) this.data.set(key, structuredClone(value));
  }

  async delete(keys: string[]) {
    this.deletes.push(keys);
    return keys.filter((key) => this.data.delete(key)).length;
  }

  async list({ prefix }: { prefix: string }) {
    return new Map([...this.data].filter(([key]) => key.startsWith(prefix)));
  }

  async getAlarm() {
    return this.alarm;
  }

  async setAlarm(time: number) {
    this.alarm = time;
    this.alarms.push(time);
  }
}

type Issue = { number: number; title: string; body: string; labels: string[]; assignees: string[]; comments: string[] };

/** A small GitHub: one run with its artifacts and jobs, and the Issues of the repository. */
export class FakeHub {
  artifacts: unknown = { artifacts: [] };
  jobs: unknown = { jobs: [] };
  archives = new Map<number, Uint8Array>();
  issues: Issue[] = [];
  /** Routes that answer 502 while the number is above zero. */
  failing = new Map<string, number>();
  /** Answers that replace a route's own, as "METHOD path". A throw is a network error. */
  override = new Map<string, () => Response>();
  /** Issues the lists do not show yet. */
  lag = false;
  /** When set, the Issues of every repository are those of this fake, with its lists, comments and timelines. */
  gate?: FakeGate;
  /** Makes a call to the gate fail with 502; given the path and query. */
  gateFail?: (path: string) => boolean;
  calls: string[] = [];
  tokens = 0;

  private view(issue: Issue) {
    return {
      number: issue.number,
      title: issue.title,
      state: 'open',
      body: issue.body,
      html_url: `https://github.com/${REPO}/issues/${issue.number}`,
      labels: issue.labels.map((name) => ({ name })),
      assignees: issue.assignees.map((login) => ({ login })),
      created_at: '2026-11-27T10:00:00Z',
      updated_at: '2026-11-27T10:00:00Z',
    };
  }

  async answer(url: string, init: RequestInit): Promise<Response> {
    const { pathname } = new URL(url);
    const route = `${init.method} ${pathname}`;
    this.calls.push(route);
    const replaced = this.override.get(route);
    if (replaced) return replaced();
    const left = this.failing.get(route) ?? 0;
    if (left > 0) {
      this.failing.set(route, left - 1);
      return Response.json({ message: SECRET_BODY }, { status: 502 });
    }
    const { gate } = this;
    if (gate && /^\/repos\/[^/]+\/[^/]+\/issues/.test(pathname)) {
      const full = pathname + new URL(url).search;
      if (this.gateFail?.(full)) return Response.json({ message: SECRET_BODY }, { status: 502 });
      try {
        const { data } = await gate.rest(init.method as string, full, init.body ? JSON.parse(init.body as string) : undefined);
        return Response.json(data, { status: init.method === 'POST' ? 201 : 200 });
      } catch {
        return Response.json({ message: SECRET_BODY }, { status: 404 });
      }
    }
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    if (route === `GET /repos/${REPO}/installation`) return json({ id: 42 });
    if (route === 'POST /app/installations/42/access_tokens') {
      this.tokens += 1;
      return json({ token: TOKEN }, 201);
    }
    const run = `/repos/${REPO}/actions/runs/${RUN}`;
    if (route === `GET ${run}/artifacts`) return json(this.artifacts);
    if (route === `GET ${run}/jobs`) return json(this.jobs);
    const download = /^GET \/repos\/[^/]+\/[^/]+\/actions\/artifacts\/(\d+)\/zip$/.exec(route);
    if (download) {
      return new Response(null, { status: 302, headers: { Location: `https://storage.example/archive/${download[1]}` } });
    }
    const stored = /^GET \/archive\/(\d+)$/.exec(route);
    if (stored) {
      const data = this.archives.get(Number(stored[1]));
      return data ? new Response(data) : new Response(null, { status: 404 });
    }
    if (route === `GET /repos/${REPO}/issues`) return json(this.lag ? [] : this.issues.map((i) => this.view(i)));
    if (route === `POST /repos/${REPO}/issues`) {
      const made = JSON.parse(init.body as string) as { title: string; body: string; labels: string[]; assignees: string[] };
      const issue = { number: this.issues.length + 1, title: made.title, body: made.body, labels: made.labels, assignees: made.assignees, comments: [] };
      this.issues.push(issue);
      return json(this.view(issue), 201);
    }
    const comment = new RegExp(`^POST /repos/${REPO}/issues/(\\d+)/comments$`).exec(route);
    if (comment) {
      const issue = this.issues[Number(comment[1]) - 1];
      issue?.comments.push((JSON.parse(init.body as string) as { body: string }).body);
      return json({ id: issue?.comments.length, body: issue?.comments.at(-1), updated_at: '2026-11-27T10:00:01Z' }, 201);
    }
    const one = new RegExp(`^GET /repos/${REPO}/issues/(\\d+)(/comments)?$`).exec(route);
    if (one) {
      const issue = this.issues[Number(one[1]) - 1];
      if (!issue) return json({}, 404);
      return json(one[2] ? issue.comments.map((body, id) => ({ id, body, updated_at: '2026-11-27T10:00:01Z' })) : this.view(issue));
    }
    return json({ message: `unexpected ${route}` }, 404);
  }
}

export let hub: FakeHub;
export let output: Mock<typeof console.log>;
export let storage: FakeStorage;
export let job: FilingJob;
let nextId: number;

beforeEach(() => {
  mock.restoreAll();
  hub = new FakeHub();
  nextId = 1;
  mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => hub.answer(url, init));
  output = mock.method(console, 'log', () => {});
  storage = new FakeStorage();
  job = new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey });
});

export const logs = (): Record<string, unknown>[] => output.mock.calls.map((call) => JSON.parse(call.arguments[0] as string));
export const reasons = () => logs().map((line) => line.reason);
export const stepsDone = () => logs().filter((line) => line.reason === 'filing-step-done').map((line) => line.step);
export const titles = () => hub.issues.map((issue) => issue.title);
export const stored = (key: string) => storage.data.get(key) as Record<string, unknown> | undefined;

export const handoff = (over: Partial<JobInput> = {}) =>
  job.fetch(new Request('https://filing-job/', { method: 'POST', body: JSON.stringify(input(over)) }));

/** Runs alarms until none is set, as the platform does; a throw is retried like the platform would. */
export async function drain(limit = 40): Promise<void> {
  for (let i = 0; i < limit && storage.alarm !== null; i += 1) {
    storage.alarm = null;
    try {
      await job.alarm();
    } catch {
      storage.alarm = Date.now();
      // The platform retries later, not in the same turn.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

export const jobOf = (over: Record<string, unknown> = {}) => ({ name: 'report', conclusion: 'success', started_at: DURING, run_attempt: 1, ...over });
export const ubuntuJob = (over: Record<string, unknown> = {}) => jobOf({ name: 'run (ubuntu-24.04)', ...over });

export function upload(name: string, content: unknown, over: Record<string, unknown> = {}): void {
  const id = nextId++;
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  hub.archives.set(id, zipOf([{ name: 'requests.json', data: text, deflate: true }]));
  (hub.artifacts as { artifacts: unknown[] }).artifacts.push({ id, name, expired: false, created_at: UPLOADED, ...over });
}

export const doc = (requests: unknown[], leg: unknown = null) => ({
  version: 1,
  run: { id: String(RUN), attempt: 1, url: 'https://example', marker: runMarker(String(RUN)) },
  leg,
  requests,
});
export const plain = (title: string, body = `body of ${title}`) => ({ title, body });
export const legScenario = (platforms: string[]) => ({
  title: 'Scenario failed: a',
  body: 'unused',
  legs: {
    platforms,
    markers: Object.fromEntries(platforms.map((p) => [p, legMarker(String(RUN), p)])),
    texts: platforms.length === 1
      ? [{ platforms, text: `on ${platforms[0]}` }]
      : [{ platforms: [platforms[0]], text: 'first' }, { platforms: [platforms[1]], text: 'second' }, { platforms, text: 'both' }],
  },
});

/** A run whose report and ubuntu leg uploaded a file each. */
export function twoFiles(): void {
  hub.jobs = { jobs: [jobOf(), ubuntuJob()] };
  upload(UBUNTU, doc([plain('from the leg'), plain('shared')], { runner: 'r' }));
  upload('requests', doc([plain('shared'), plain('from the report')]));
}

/** Importers cannot assign the bindings above, so a test replaces them through these. */
export function setStorage(next: FakeStorage): FakeStorage {
  return (storage = next);
}

export function setJob(next: FilingJob): void {
  job = next;
}

/** A fresh job, storage and hub, as after a deploy that lost nothing. */
export function fresh(): void {
  hub = new FakeHub();
  nextId = 1;
  storage = new FakeStorage();
  job = new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey });
}
