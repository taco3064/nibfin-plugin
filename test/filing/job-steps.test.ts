/*
 * The filing job over many steps: bounded steps, cut-offs, restarts of the journal and of another
 * stored format, and state stored in pieces.
 */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { E2eLine } from '../../src/filing/e2e-run.ts';
import { CHUNK, FilingJob, MAX_STEP_CALLS, MAX_TRIES, STATE_FORMAT } from '../../src/filing/job.ts';
import { FakeGate } from './fake.ts';
import { runMarker } from './helpers.ts';
import { fileBatch } from './one-pass.ts';
import {
  doc,
  drain,
  fresh,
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
  REPO,
  RUN,
  setJob,
  stepsDone,
  storage,
  stored,
  titles,
  twoFiles,
  UBUNTU,
  ubuntuJob,
  upload,
} from './job-helpers.ts';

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
  setJob(new FilingJob({ storage }, {}));
  await assert.rejects(job.alarm());
  assert.equal(stored('job')?.tries, 1);
  assert.equal(hub.issues.length, 0);

  setJob(new FilingJob({ storage }, { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey }));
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
