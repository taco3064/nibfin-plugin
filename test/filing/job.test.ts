import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import { fileBatch, type E2eLine } from '../../src/filing/e2e-run.ts';
import { CHUNK, FilingJob, MAX_STEP_CALLS, MAX_TRIES, STATE_FORMAT, type JobInput, type JobStorage } from '../../src/filing/job.ts';
import { FakeGate } from './fake.ts';
import { legMarker, runMarker } from './helpers.ts';
import { zipOf } from './zip-build.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const REPO = 'taco3064/nibfin-e2e';
const RUN = 500;
const TOKEN = 'job-test-installation-token';
const SECRET_BODY = 'text-only-found-in-bodies';
const SINCE = '2026-11-27T09:00:00Z';
const DURING = '2026-11-27T09:05:00Z';
const UPLOADED = '2026-11-27T09:20:00Z';
const UBUNTU = 'requests-ubuntu-24.04';

const input = (over: Partial<JobInput> = {}): JobInput => ({
  repository: REPO,
  delivery: 'delivery-1',
  run: { id: RUN, attempt: 1, since: SINCE, url: 'https://run.example', title: 'e2e · manual' },
  assignee: 'taco3064',
  mode: 'write',
  ...over,
});

/** A Durable Object's storage and alarm in memory. */
class FakeStorage implements JobStorage {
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
class FakeHub {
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

let hub: FakeHub;
let output: Mock<typeof console.log>;
let storage: FakeStorage;
let job: FilingJob;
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

const logs = (): Record<string, unknown>[] => output.mock.calls.map((call) => JSON.parse(call.arguments[0] as string));
const reasons = () => logs().map((line) => line.reason);
const stepsDone = () => logs().filter((line) => line.reason === 'filing-step-done').map((line) => line.step);
const titles = () => hub.issues.map((issue) => issue.title);
const stored = (key: string) => storage.data.get(key) as Record<string, unknown> | undefined;

const handoff = (over: Partial<JobInput> = {}) =>
  job.fetch(new Request('https://filing-job/', { method: 'POST', body: JSON.stringify(input(over)) }));

/** Runs alarms until none is set, as the platform does; a throw is retried like the platform would. */
async function drain(limit = 40): Promise<void> {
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

const jobOf = (over: Record<string, unknown> = {}) => ({ name: 'report', conclusion: 'success', started_at: DURING, run_attempt: 1, ...over });
const ubuntuJob = (over: Record<string, unknown> = {}) => jobOf({ name: 'run (ubuntu-24.04)', ...over });

function upload(name: string, content: unknown, over: Record<string, unknown> = {}): void {
  const id = nextId++;
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  hub.archives.set(id, zipOf([{ name: 'requests.json', data: text, deflate: true }]));
  (hub.artifacts as { artifacts: unknown[] }).artifacts.push({ id, name, expired: false, created_at: UPLOADED, ...over });
}

const doc = (requests: unknown[], leg: unknown = null) => ({
  version: 1,
  run: { id: String(RUN), attempt: 1, url: 'https://example', marker: runMarker(String(RUN)) },
  leg,
  requests,
});
const plain = (title: string, body = `body of ${title}`) => ({ title, body });
const legScenario = (platforms: string[]) => ({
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
function twoFiles(): void {
  hub.jobs = { jobs: [jobOf(), ubuntuJob()] };
  upload(UBUNTU, doc([plain('from the leg'), plain('shared')], { runner: 'r' }));
  upload('requests', doc([plain('shared'), plain('from the report')]));
}

test('a handed-over run is accepted with 202, and filed one bounded step per alarm', async () => {
  twoFiles();
  const response = await handoff();
  assert.equal(response.status, 202);
  assert.deepEqual(logs()[0], {
    reason: 'filing-job-accepted',
    step: null,
    status: null,
    found: 'new',
    delivery: 'delivery-1',
    repository: REPO,
    run: RUN,
    attempt: 1,
  });
  // Nothing was read or written by the handoff itself.
  assert.deepEqual(hub.calls, []);
  assert.equal(storage.alarms.length, 1);

  await drain();
  assert.deepEqual(stepsDone(), [
    'read-run',
    'read-artifact',
    'read-artifact',
    'failed-jobs',
    // Each batch: its start, then one step for each of its two subjects.
    ...Array<string>(6).fill('file-batch'),
  ]);
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
  assert.deepEqual(reasons().filter((r) => r === 'filing-finished' || r === 'filing-given-up'), ['filing-finished']);
  assert.equal(stored('job')?.status, 'finished');
  // Only the job record stays once the run is finished.
  assert.deepEqual([...storage.data.keys()], ['job']);
  assert.ok([...storage.puts, ...storage.deletes].every((keys) => keys.length <= 128));
  // One alarm per step, and every step that reads or writes made its own token.
  assert.equal(storage.alarms.length, 1 + 10);
  assert.equal(hub.tokens, 3 + 6);
  const text = output.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  for (const secret of [TOKEN, SECRET_BODY, 'PRIVATE KEY']) assert.ok(!text.includes(secret), secret);
  for (const line of logs()) assert.deepEqual([line.delivery, line.repository, line.run, line.attempt], ['delivery-1', REPO, RUN, 1]);
});

test('a later batch counts what an earlier step wrote before any list shows it', async () => {
  hub.jobs = { jobs: [jobOf(), ubuntuJob()] };
  upload(UBUNTU, doc([legScenario(['linux'])], { runner: 'r' }));
  upload('requests', doc([legScenario(['linux', 'windows'])]));
  await handoff();
  hub.lag = true;
  await drain();
  const decisions = logs().filter((l) => l.reason === 'filing-decision').map((l) => `${l.artifact}: ${l.decision}`);
  assert.deepEqual(decisions, [`${UBUNTU}: created`, 'requests: commented']);
  assert.equal(hub.issues.length, 1);
});

test('log mode files nothing and makes no token for a batch', async () => {
  twoFiles();
  await handoff({ mode: 'log' });
  await drain();
  assert.deepEqual(hub.issues, []);
  assert.ok(!hub.calls.some((call) => call.startsWith('POST /repos')));
  assert.equal(hub.tokens, 3);
  assert.deepEqual(logs().filter((l) => l.reason === 'filing-would-file').map((l) => l.title), [
    'from the leg',
    'shared',
    'shared',
    'from the report',
  ]);
  assert.equal(stored('job')?.status, 'finished');
});

test('a run with nothing to file goes from the reads to the end without a batch step', async () => {
  hub.jobs = { jobs: [jobOf({ conclusion: 'skipped' })] };
  await handoff();
  await drain();
  assert.deepEqual(stepsDone(), ['read-run', 'failed-jobs']);
  assert.equal(stored('job')?.status, 'finished');

  // An empty file has no batch either.
  const empty = new FilingJob({ storage: (storage = new FakeStorage()) }, { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: privateKey });
  job = empty;
  hub.jobs = { jobs: [jobOf()] };
  hub.artifacts = { artifacts: [] };
  upload('requests', doc([]));
  output.mock.resetCalls();
  await handoff();
  await drain();
  assert.deepEqual(stepsDone(), ['read-run', 'read-artifact', 'failed-jobs']);
});

test('a requests file longer than a chunk is stored in pieces and filed whole', async () => {
  hub.jobs = { jobs: [jobOf()] };
  const big = 'x'.repeat(2 * CHUNK + 5);
  upload('requests', doc([plain('big', big), plain('small')]));
  await handoff();
  // read-run, then read-artifact
  for (let i = 0; i < 2; i += 1) {
    storage.alarm = null;
    await job.alarm();
  }
  assert.deepEqual(stored('read:0'), { state: 'usable', problem: null, marker: runMarker(String(RUN)), count: 2, chunks: 3 });
  for (const k of [0, 1, 2]) assert.ok(typeof storage.data.get(`subjects:0:${k}`) === 'string');
  assert.ok((storage.data.get('subjects:0:0') as string).length <= CHUNK);
  assert.equal(storage.data.has('subjects:0:3'), false);
  await drain();
  assert.deepEqual(titles(), ['big', 'small']);
});

test('a newer attempt supersedes the job: it files nothing and finishes', async () => {
  twoFiles();
  hub.jobs = { jobs: [jobOf({ run_attempt: 2 })] };
  await handoff();
  await drain();
  assert.deepEqual(hub.issues, []);
  assert.deepEqual(reasons(), ['filing-job-accepted', 'filing-superseded']);
  assert.equal(stored('job')?.status, 'finished');
  assert.deepEqual([...storage.data.keys()], ['job']);
});

test('the reads about a cancelled job (R8.28) mint a token only when needed, and decide as before', async () => {
  const runName = `/repos/${REPO}/actions/runs/${RUN}`;
  hub.jobs = { jobs: [jobOf({ conclusion: 'cancelled' })] };
  await handoff({ run: { ...input().run, title: 'e2e · retest taco3064/nibfin-core#7' } });
  const original = hub.answer.bind(hub);
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    if (new URL(url).pathname.endsWith('/workflows/e2e.yml/runs')) {
      return Response.json({
        workflow_runs: [{ id: 600, display_title: 'e2e · retest x', created_at: '2026-11-27T09:10:00Z' }],
      });
    }
    return original(url, init);
  });
  await drain();
  assert.deepEqual(hub.issues, []);
  assert.ok(logs().some((l) => l.reason === 'filing-not-filed' && l.laterRun === 600));
  assert.ok(!hub.calls.includes(`GET ${runName}`));
  assert.equal(stored('job')?.status, 'finished');
});

test('a job that failed is filed as a Job failed request in its own step', async () => {
  hub.jobs = { jobs: [jobOf({ conclusion: 'failure', steps: [{ name: 'report', conclusion: 'failure' }] }), { name: 'other', conclusion: 'success' }] };
  await handoff();
  await drain();
  assert.deepEqual(titles(), ['Job failed: report']);
  assert.deepEqual(stepsDone(), ['read-run', 'read-artifact', 'failed-jobs', 'file-batch', 'file-batch']);
  // No cancelled job: no token for the failed-jobs step.
  assert.equal(hub.tokens, 3);
});

test('a download that fails is logged and the artifact is unusable, not a failed step', async () => {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', doc([plain('x')]));
  hub.archives.clear();
  await handoff();
  await drain();
  assert.ok(logs().some((l) => l.reason === 'github-api-failed' && l.step === 'artifact' && l.status === 404));
  assert.deepEqual(titles(), ['Job failed: report']);
  assert.ok(!reasons().includes('filing-step-retried'));
});

const tooLarge = 16 * 1024 * 1024 + 1;
const unreachable = () => {
  throw new TypeError(SECRET_BODY);
};

for (const [name, route, answer, problem] of [
  ['the archive answers without a redirect', 'GET /repos/taco3064/nibfin-e2e/actions/artifacts/1/zip', () => new Response(SECRET_BODY, { status: 410 }), 'download failed'],
  ['the storage refuses', 'GET /archive/1', () => new Response(SECRET_BODY, { status: 502 }), 'download failed'],
  ['the redirect has no Location', 'GET /repos/taco3064/nibfin-e2e/actions/artifacts/1/zip', () => new Response(null, { status: 302 }), 'download failed'],
  ['the storage cannot be reached', 'GET /archive/1', unreachable, 'download failed'],
  ['the declared size is over the cap', 'GET /archive/1', () => new Response('x', { headers: { 'Content-Length': `${tooLarge}` } }), 'download failed'],
  ['the body is over the cap', 'GET /archive/1', () => new Response(new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
  })), 'download failed'],
  ['the answer has no body', 'GET /archive/1', () => new Response(null), 'bad zip'],
] as [string, string, () => Response, string][]) {
  test(`when ${name}, the artifact is unusable and its job is filed`, async () => {
    hub.jobs = { jobs: [jobOf()] };
    upload('requests', doc([plain('x')]));
    hub.override.set(route, answer);
    await handoff({ mode: 'log' });
    await drain();
    const artifact = logs().find((l) => l.reason === 'filing-artifact');
    assert.equal(artifact?.problem, problem);
    assert.equal(logs().find((l) => l.reason === 'filing-would-file')?.title, 'Job failed: report');
    assert.ok(!reasons().includes('filing-step-retried'));
    assert.ok(!output.mock.calls.some((call) => String(call.arguments[0]).includes(SECRET_BODY)));
  });
}

test('a step that fails is retried from the persisted state', async () => {
  twoFiles();
  hub.failing.set(`GET /repos/${REPO}/actions/runs/${RUN}/jobs`, 4);
  await handoff();
  await assert.rejects(job.alarm());
  assert.deepEqual(stored('job')?.cursor, { step: 'read-run' });
  assert.equal(stored('job')?.tries, 1);
  assert.deepEqual(logs().at(-1), {
    reason: 'filing-step-retried',
    step: 'read-run',
    status: 502,
    failed: 'filing',
    delivery: 'delivery-1',
    repository: REPO,
    run: RUN,
    attempt: 1,
  });
  await drain();
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
  assert.equal(stored('job')?.tries, 0);
  assert.equal(stored('job')?.status, 'finished');
});

test('a failing token, a list without items and missing credentials each fail the step with their status', async () => {
  twoFiles();
  await handoff();
  hub.failing.set('POST /app/installations/42/access_tokens', 4);
  await assert.rejects(job.alarm());
  assert.deepEqual(
    [logs().at(-1)?.reason, logs().at(-1)?.failed, logs().at(-1)?.status],
    ['filing-step-retried', 'token', 502],
  );

  hub.artifacts = null;
  await assert.rejects(job.alarm());
  assert.deepEqual([logs().at(-1)?.failed, logs().at(-1)?.status], ['filing', null]);

  job = new FilingJob({ storage }, {});
  await assert.rejects(job.alarm());
  assert.deepEqual([logs().at(-1)?.failed, logs().at(-1)?.status], [null, null]);
});

test('a step that keeps failing is given up with its step and status, and keeps its state', async () => {
  twoFiles();
  hub.failing.set(`GET /repos/${REPO}/actions/runs/${RUN}/artifacts`, 1000);
  await handoff();
  await drain();
  assert.equal(reasons().filter((r) => r === 'filing-step-retried').length, MAX_TRIES - 1);
  assert.deepEqual(logs().at(-1), {
    reason: 'filing-given-up',
    step: 'read-run',
    status: 502,
    failed: 'filing',
    delivery: 'delivery-1',
    repository: REPO,
    run: RUN,
    attempt: 1,
  });
  assert.equal(stored('job')?.status, 'given-up');
  assert.deepEqual(stored('job')?.cursor, { step: 'read-run' });
  assert.equal(storage.alarm, null);

  // An alarm that still arrives does nothing more.
  const count = output.mock.callCount();
  await job.alarm();
  assert.equal(output.mock.callCount(), count);

  // Redelivery resumes it from the persisted step once GitHub answers.
  hub.failing.clear();
  const response = await handoff();
  assert.equal(response.status, 202);
  assert.deepEqual(logs().at(-1), { ...logs().at(-1), reason: 'filing-job-accepted', found: 'given-up', step: 'read-run' });
  assert.equal(stored('job')?.status, 'running');
  await drain();
  assert.equal(stored('job')?.status, 'finished');
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
});

test('a step entered with its tries used up was cut off: it is given up without running', async () => {
  twoFiles();
  await handoff();
  await storage.put({ job: { ...stored('job'), tries: MAX_TRIES } });
  const calls = hub.calls.length;
  await job.alarm();
  assert.equal(hub.calls.length, calls);
  assert.deepEqual(logs().at(-1), {
    reason: 'filing-given-up',
    step: 'read-run',
    status: null,
    failed: null,
    delivery: 'delivery-1',
    repository: REPO,
    run: RUN,
    attempt: 1,
  });
  assert.equal(stored('job')?.status, 'given-up');
});

test('an alarm without a running job does nothing', async () => {
  await job.alarm();
  await storage.put({ job: { input: input(), status: 'finished', cursor: { step: 'finish' }, tries: 0 } });
  await job.alarm();
  assert.equal(output.mock.callCount(), 0);
  assert.deepEqual(hub.calls, []);
});

test('redelivery: a finished run is not filed again, and one in another mode starts over', async () => {
  twoFiles();
  await handoff({ mode: 'log' });
  await drain();
  assert.deepEqual(hub.issues, []);

  const calls = hub.calls.length;
  await handoff({ mode: 'log' });
  assert.equal(logs().at(-1)?.found, 'finished');
  assert.equal(storage.alarm, null);
  assert.equal(hub.calls.length, calls);

  await handoff({ mode: 'write' });
  assert.equal(logs().at(-1)?.found, 'restarted');
  assert.equal(storage.alarm === null, false);
  await drain();
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);

  const writes = hub.issues.length;
  await handoff({ mode: 'write' });
  await drain();
  assert.equal(hub.issues.length, writes);
});

test('redelivery: a running job continues without a second alarm, or gets one when none is set', async () => {
  twoFiles();
  await handoff();
  const alarms = storage.alarms.length;
  await handoff({ delivery: 'delivery-2' });
  assert.equal(logs().at(-1)?.found, 'running');
  assert.equal(storage.alarms.length, alarms);
  assert.equal((stored('job')?.input as JobInput).delivery, 'delivery-2');

  // A stalled job, as after a crash between the progress write and the alarm.
  storage.alarm = null;
  await handoff({ delivery: 'delivery-3' });
  assert.equal(storage.alarms.length, alarms + 1);
  await drain();
  assert.equal(stored('job')?.status, 'finished');
  assert.equal(hub.issues.length, 3);
});

test('redelivery in another mode restarts a running job and clears its state', async () => {
  twoFiles();
  await handoff({ mode: 'log' });
  await job.alarm();
  await job.alarm();
  assert.equal(stored('run') === undefined, false);
  await handoff({ mode: 'write', delivery: 'delivery-2' });
  assert.equal(logs().at(-1)?.found, 'restarted');
  assert.equal(stored('run'), undefined);
  assert.deepEqual(stored('job')?.cursor, { step: 'read-run' });
  assert.equal((stored('job')?.input as JobInput).mode, 'write');
  await drain();
  assert.equal(stored('job')?.status, 'finished');
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
});

test('redelivery while a step runs leaves the job alone', async () => {
  twoFiles();
  await handoff();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = hub.answer.bind(hub);
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    await held;
    return original(url, init);
  });
  storage.alarm = null;
  const running = job.alarm();
  await new Promise((resolve) => setImmediate(resolve));
  const tries = stored('job')?.tries;
  const alarms = storage.alarms.length;
  await handoff({ delivery: 'delivery-2' });
  assert.equal(logs().at(-1)?.found, 'busy');
  assert.equal(storage.alarms.length, alarms);
  assert.equal(stored('job')?.tries, tries);
  assert.equal((stored('job')?.input as JobInput).delivery, 'delivery-1');
  release();
  await running;
  assert.equal(storage.alarms.length, alarms + 1);
});

test('when the job\'s state is gone, filing starts over and recognizes its earlier writes', async () => {
  twoFiles();
  await handoff();
  await drain();
  assert.equal(hub.issues.length, 3);

  storage = new FakeStorage();
  job = new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey });
  output.mock.resetCalls();
  await handoff();
  assert.equal(logs()[0]?.found, 'new');
  await drain();
  assert.equal(hub.issues.length, 3);
  const decisions = logs().filter((l) => l.reason === 'filing-decision').map((l) => l.decision);
  assert.ok(decisions.length > 0 && decisions.every((d) => d === 'already filed'));
});

/** Runs one alarm after the other, as the platform does, and reports the most fetches any of them made. */
async function drainCounting(limit = 400): Promise<number> {
  let most = 0;
  for (let i = 0; i < limit && storage.alarm !== null; i += 1) {
    storage.alarm = null;
    const before = hub.calls.length;
    try {
      await job.alarm();
    } catch {
      storage.alarm = Date.now();
      await new Promise((resolve) => setImmediate(resolve));
    }
    most = Math.max(most, hub.calls.length - before);
  }
  return most;
}

/** Alarms until `done` holds, or fails. */
async function until(done: () => boolean, limit = 60): Promise<void> {
  for (let i = 0; i < limit && !done(); i += 1) {
    storage.alarm = null;
    await job.alarm();
  }
  assert.ok(done(), 'the state was not reached');
}

const cursorOf = () => stored('job')?.cursor as { step: string; index?: number; at?: 'start' | number };

/** A fresh job, storage and hub, as after a deploy that lost nothing. */
function fresh(): void {
  hub = new FakeHub();
  nextId = 1;
  storage = new FakeStorage();
  job = new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey });
}

/**
 * Makes the next storage commit fail whole, as an invocation that is cut off: the calls a commit
 * issues together all fail, so that none of them takes effect.
 */
function cutNextPut(): { armed: () => void } {
  let armed = false;
  let dead = false;
  const put = storage.put.bind(storage);
  const remove = storage.delete.bind(storage);
  const guard = () => {
    if (armed) {
      armed = false;
      dead = true;
      setImmediate(() => {
        dead = false;
      });
    }
    if (dead) throw new Error('cut off');
  };
  mock.method(storage, 'put', async (entries: Record<string, unknown>) => {
    guard();
    return put(entries);
  });
  mock.method(storage, 'delete', async (keys: string[]) => {
    guard();
    return remove(keys);
  });
  return {
    armed: () => {
      armed = true;
    },
  };
}

/** The writes GitHub received, and a hook that runs after the `n`-th. */
function afterWrite(n: number, run: () => void): void {
  const original = hub.answer.bind(hub);
  let writes = 0;
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    const answered = await original(url, init);
    if (init.method === 'POST' && new URL(url).pathname.startsWith(`/repos/${REPO}/issues`) && ++writes === n) run();
    return answered;
  });
}

const legTitled = (title: string, platforms = ['linux']) => ({ ...legScenario(platforms), title });

/** A gate whose repository holds earlier closed requests for each title, and a covering Issue for the first. */
function history(titles: string[], perTitle: number): FakeGate {
  const gate = new FakeGate();
  const old = '2026-10-01T00:00:00Z';
  for (const title of titles) {
    for (let i = 0; i < perTitle; i += 1) {
      gate.addIssue(REPO, { title, state: 'closed', labels: ['request'], body: 'earlier', created_at: old, updated_at: old });
    }
  }
  // The first title's second request has a scope Issue on its Origin chain, which covers it.
  gate.addIssue(REPO, {
    title: 'Scope: the cause',
    labels: ['scope'],
    body: `Origin: https://github.com/${REPO}/issues/2`,
    created_at: old,
    updated_at: old,
  });
  return gate;
}

const issuesOf = (gate: FakeGate) => JSON.stringify(gate.repo(REPO));
const decisions = () => logs().filter((l) => l.reason === 'filing-decision').map((l) => [l.artifact, l.title, l.decision, l.number]);

test('long histories are filed over bounded steps, with the same results as one pass', async () => {
  const titles = ['Scenario failed: s0', 'Scenario failed: s1', 'Scenario failed: s2', 'Scenario failed: s3'];
  const leg = [...titles.slice(0, 3).map((t) => legTitled(t)), plain('a plain one')];
  const final = [legTitled(titles[3] as string, ['linux', 'windows']), legTitled(titles[0] as string, ['windows']), plain('a plain one')];
  hub.jobs = { jobs: [jobOf(), ubuntuJob()] };
  upload(UBUNTU, doc(leg, { runner: 'r' }));
  upload('requests', doc(final));
  hub.gate = history(titles, 30);
  await handoff();
  const most = await drainCounting();

  assert.equal(stored('job')?.status, 'finished');
  // No step makes more fetches than one token (two) and the step's budget of live calls.
  assert.ok(most <= 2 + MAX_STEP_CALLS, `a step made ${most} fetches`);
  assert.ok(stepsDone().length > 20, 'the batches are filed in many steps');

  const reference = history(titles, 30);
  const carry = { records: [] };
  const lines: E2eLine[] = [];
  const run = input().run;
  const files = (marker: string, artifact: string, subjects: typeof leg) => ({ marker, entries: subjects.map((subject) => ({ artifact, subject })) });
  const marker = runMarker(String(RUN));
  const target = { client: reference, repository: REPO, assignee: 'taco3064', run, log: (line: E2eLine) => lines.push(line) };
  await fileBatch(target, files(marker, UBUNTU, leg), carry);
  await fileBatch(target, files(marker, 'requests', final), carry);
  assert.equal(issuesOf(hub.gate), issuesOf(reference));
  assert.deepEqual(decisions(), lines.map((l) => (l as Extract<E2eLine, { reason: 'filing-decision' }>)).map((l) => [l.artifact, l.title, l.decision, l.number]));
  // The first title's request was covered, as in one pass, and the windows leg is a comment on it.
  assert.ok(decisions().some((d) => d[2] === 'commented'));

  // What the subjects share was read once for the run, not once per batch or per subject.
  const reads = hub.gate.reads;
  assert.equal(reads.filter((r) => r.includes('state=open&labels=request')).length, 1);
  assert.equal(reads.filter((r) => r.includes('state=all&labels=request&per_page=100&page=1')).length, 1);
  assert.deepEqual([...storage.data.keys()], ['job']);
});

test('a cut off at any write is redone without a duplicate', async () => {
  for (const cut of [1, 2, 3, 4]) {
    fresh();
    output.mock.resetCalls();
    twoFiles();
    await handoff();
    const put = cutNextPut();
    afterWrite(cut, put.armed);
    await drain();
    assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report'], `cut after write ${cut}`);
    assert.deepEqual(decisions().map((d) => d[2]).slice(-2), ['already filed', 'created'], `cut after write ${cut}`);
    assert.equal(stored('job')?.status, 'finished');
  }
});

test('a stored format older than the code starts the batch over, and finds what the dropped journal sent', async () => {
  twoFiles();
  await handoff();
  await until(() => cursorOf().step === 'file-batch' && cursorOf().at === 0);
  const put = cutNextPut();
  afterWrite(1, put.armed);
  await assert.rejects(job.alarm());
  assert.equal(hub.issues.length, 1);
  assert.ok(storage.data.has('journal:meta'));
  storage.data.set('journal:meta', { format: STATE_FORMAT - 1, chunks: 1 });
  await drain();
  const restarted = logs().filter((l) => l.reason === 'filing-batch-restarted');
  assert.deepEqual(restarted.map((l) => [l.step, l.cause]), [['file-batch', 'format']]);
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
  assert.deepEqual(decisions().slice(0, 2).map((d) => d[2]), ['already filed', 'created']);
  assert.equal(stored('job')?.status, 'finished');
});

test('state of another format between batches, or a subject without its context, restarts the batch', async () => {
  twoFiles();
  await handoff();
  await until(() => cursorOf().step === 'file-batch');
  assert.equal('at' in cursorOf(), false);
  storage.alarm = null;
  await job.alarm();
  assert.ok(storage.data.has('shared:meta'));
  assert.equal(cursorOf().at, 0);
  // A shared snapshot of an older format.
  storage.data.set('shared:meta', { format: STATE_FORMAT + 1, chunks: 1 });
  storage.alarm = null;
  await job.alarm();
  assert.deepEqual(cursorOf(), { step: 'file-batch', index: 0, at: 'start' });
  assert.equal(storage.data.has('shared:meta'), false);
  // A cursor on a subject whose context is gone.
  await storage.put({ job: { ...stored('job'), cursor: { step: 'file-batch', index: 0, at: 1 } } });
  storage.alarm = null;
  await job.alarm();
  assert.deepEqual(cursorOf(), { step: 'file-batch', index: 0, at: 'start' });
  assert.deepEqual(logs().filter((l) => l.reason === 'filing-batch-restarted').map((l) => l.cause), ['format', 'format']);
  await drain();
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
});

/** A run whose one subject needs several steps. */
function longSubject(): void {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', doc([legTitled('Scenario failed: s0')]));
  hub.gate = history(['Scenario failed: s0'], 30);
}

test('a journal that does not fit the rules restarts the batch and fails the step, which is then retried', async () => {
  longSubject();
  await handoff();
  await until(() => storage.data.has('journal:meta') && cursorOf().at === 0);
  const journal = JSON.parse(storage.data.get('journal:0') as string) as { path: string }[];
  journal[0] = { ...journal[0] as object, path: '/repos/other/issues' } as (typeof journal)[number];
  storage.data.set('journal:0', JSON.stringify(journal));
  const before = hub.gate?.writes.length;
  // A record stored before the count existed has none.
  const older = { ...stored('job') } as Record<string, unknown>;
  delete older.restarts;
  await storage.put({ job: older });
  await assert.rejects(job.alarm());
  assert.equal(before, 0);
  assert.deepEqual(cursorOf(), { step: 'file-batch', index: 0, at: 'start' });
  assert.deepEqual([...storage.data.keys()].filter((k) => /^(journal|ctx|shared):/.test(k)), []);
  assert.equal(stored('job')?.restarts, 1);
  assert.equal(stored('job')?.tries, 1);
  assert.deepEqual(logs().filter((l) => l.reason === 'filing-batch-restarted').map((l) => l.cause), ['mismatch']);
  await drain();
  assert.equal(stored('job')?.status, 'finished');
  assert.equal(hub.gate?.writes.length, 1);
});

test('a mismatch that repeats ends in given-up, and a redelivery starts again from fresh state', async () => {
  longSubject();
  await handoff();
  const get = storage.get.bind(storage);
  const corrupt = mock.method(storage, 'get', async (key: string) => {
    const value = await get(key);
    return /^journal:\d+$/.test(key) ? (value as string).replace('"path":"/repos', '"path":"/rEpos') : value;
  });
  await drain(120);
  assert.equal(stored('job')?.status, 'given-up');
  assert.equal(logs().at(-1)?.reason, 'filing-given-up');
  assert.equal(logs().filter((l) => l.reason === 'filing-batch-restarted').length, MAX_TRIES);
  assert.deepEqual(hub.gate?.writes, []);

  corrupt.mock.restore();
  await handoff();
  assert.equal(stored('job')?.restarts, 0);
  await drain();
  assert.equal(stored('job')?.status, 'finished');
  assert.equal(hub.gate?.writes.length, 1);
});

test('a failed shared read fails that batch, which the next batch reads again', async () => {
  hub.jobs = { jobs: [jobOf(), ubuntuJob()] };
  upload(UBUNTU, doc([plain('first')], { runner: 'r' }));
  upload('requests', doc([plain('second')]));
  hub.gate = new FakeGate();
  hub.gateFail = (path) => path.includes('state=open');
  await handoff();
  await until(() => cursorOf().step === 'file-batch');
  await job.alarm();
  assert.deepEqual(decisions(), [[UBUNTU, 'first', 'failed', null]]);
  assert.match(String(logs().at(-2)?.reason), /filing-decision|filing-step-done/);
  assert.equal(storage.data.has('shared:meta'), false);
  assert.equal(cursorOf().index, 1);
  hub.gateFail = undefined;
  await drain();
  assert.deepEqual(decisions().map((d) => d[2]), ['failed', 'created']);
  assert.deepEqual(hub.gate.repo(REPO).map((i) => i.title), ['second']);
});

test('a failed read of the earlier requests is kept for the batch, and read again by the next', async () => {
  hub.jobs = { jobs: [jobOf(), ubuntuJob()] };
  const one = (t: string) => legTitled(`Scenario failed: ${t}`);
  upload(UBUNTU, doc([one('a'), one('b')], { runner: 'r' }));
  upload('requests', doc([one('c')]));
  hub.gate = history(['Scenario failed: c'], 2);
  let tried = 0;
  hub.gateFail = (path) => path.includes('state=all&labels=request') && ++tried > 0;
  await handoff();
  await until(() => cursorOf().step === 'file-batch' && cursorOf().index === 1);
  // One read, with its four attempts, failed for the first batch: its second subject did not try again.
  assert.equal(tried, 4);
  hub.gateFail = undefined;
  await drain();
  // The next batch read it again, and its subject was covered by the scope Issue on the Origin chain.
  assert.deepEqual(decisions().map((d) => d[2]), ['created', 'created', 'commented']);
  assert.ok(hub.gate.repo(REPO).some((i) => i.title === 'Scenario failed: a'));
});

test('input that cannot be filed fails its batch without a call and goes on', async () => {
  twoFiles();
  await handoff({ assignee: '' });
  await drain();
  assert.deepEqual(hub.issues, []);
  assert.deepEqual(decisions().map((d) => d[2]), ['failed', 'failed', 'failed', 'failed']);
  assert.equal(stored('job')?.status, 'finished');
});

test('a token that cannot be minted, or a journal that cannot be saved, fails the step and leaves nothing sent', async () => {
  twoFiles();
  await handoff();
  await until(() => cursorOf().step === 'file-batch');
  job = new FilingJob({ storage }, {});
  await assert.rejects(job.alarm());
  assert.equal(stored('job')?.tries, 1);
  assert.equal(hub.issues.length, 0);

  job = new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey });
  await until(() => cursorOf().at === 0);
  const put = storage.put.bind(storage);
  const failing = mock.method(storage, 'put', async (entries: Record<string, unknown>) => {
    if ('journal:meta' in entries) throw new Error('storage failed');
    return put(entries);
  });
  await assert.rejects(job.alarm());
  assert.equal(hub.issues.length, 0);
  failing.mock.restore();
  await drain();
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
});

test('redelivery in another mode drops the state of a batch in progress', async () => {
  longSubject();
  await handoff();
  await until(() => storage.data.has('journal:meta') && cursorOf().at === 0);
  assert.ok(storage.data.has('ctx:meta') && storage.data.has('shared:meta'));
  await handoff({ mode: 'log', delivery: 'delivery-2' });
  assert.equal(logs().at(-1)?.found, 'restarted');
  assert.deepEqual([...storage.data.keys()], ['job']);
});

test('a state longer than a piece is stored in pieces, and a piece that is no longer needed is deleted', async () => {
  longSubject();
  const big = 'x'.repeat(CHUNK + 10);
  hub.gate?.addIssue(REPO, { title: 'Scenario failed: s0', body: `<!-- ${big} -->`, labels: ['request'], state: 'closed', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' });
  await handoff();
  await until(() => storage.data.has('journal:meta') && cursorOf().at === 0);
  assert.ok(storage.data.has('journal:1'));
  await drain();
  assert.equal(stored('job')?.status, 'finished');
  assert.deepEqual([...storage.data.keys()], ['job']);

  // A context that was stored in two pieces becomes one when the next subject has been filed.
  fresh();
  twoFiles();
  await handoff();
  await until(() => cursorOf().at === 0);
  const text = storage.data.get('ctx:0') as string;
  storage.data.set('ctx:0', text.slice(0, 10));
  storage.data.set('ctx:1', text.slice(10));
  storage.data.set('ctx:meta', { format: STATE_FORMAT, chunks: 2 });
  storage.alarm = null;
  await job.alarm();
  assert.equal(cursorOf().at, 1);
  assert.equal(storage.data.has('ctx:1'), false);
  await drain();
  assert.deepEqual(titles(), ['from the leg', 'shared', 'from the report']);
});
