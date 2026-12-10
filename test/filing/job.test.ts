import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { CHUNK, FilingJob, MAX_TRIES, type JobInput } from '../../src/filing/job.ts';
import { runMarker } from './helpers.ts';
import {
  doc,
  drain,
  FakeStorage,
  handoff,
  hub,
  input,
  job,
  jobOf,
  legScenario,
  logs,
  output,
  plain,
  privateKey,
  reasons,
  REPO,
  RUN,
  SECRET_BODY,
  setJob,
  setStorage,
  stepsDone,
  storage,
  stored,
  titles,
  TOKEN,
  twoFiles,
  UBUNTU,
  ubuntuJob,
  upload,
} from './job-helpers.ts';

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
  const empty = new FilingJob({ storage: setStorage(new FakeStorage()) }, { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: privateKey });
  setJob(empty);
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
  assert.deepEqual(stored('read:0'), { state: 'usable', problem: null, marker: runMarker(String(RUN)), count: 2, chunks: 3, version: 1 });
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

  setJob(new FilingJob({ storage }, {}));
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

  setStorage(new FakeStorage());
  setJob(new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey }));
  output.mock.resetCalls();
  await handoff();
  assert.equal(logs()[0]?.found, 'new');
  await drain();
  assert.equal(hub.issues.length, 3);
  const decisions = logs().filter((l) => l.reason === 'filing-decision').map((l) => l.decision);
  assert.ok(decisions.length > 0 && decisions.every((d) => d === 'already filed'));
});
