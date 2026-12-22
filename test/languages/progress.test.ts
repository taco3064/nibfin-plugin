import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { MAX_TRIES } from '../../src/filing/job.ts';
import { LanguageJob, type LanguageJobStorage } from '../../src/languages/job.ts';
import { LanguageMatch } from '../../src/languages/match.ts';
import { dropLanguageChecks } from '../../src/languages/wake.ts';
import { pokeMatching } from '../../src/languages/progress.ts';
import type { JobStorage } from '../../src/filing/job.ts';
import { JobMemory } from '../notion/fake.ts';
import { REPO, World } from './helpers.ts';

/** The shared matching object, with a pause and a failure before each command. */
class Hub {
  readonly storage = new JobMemory();
  readonly object: LanguageMatch;
  calls: { path: string; body: { installationId: number; repositories?: number[]; scope?: unknown } }[] = [];
  failing = new Set<string>();
  before: (path: string) => Promise<void> = async () => {};

  constructor(world: World) {
    this.object = new LanguageMatch({ storage: this.storage as unknown as JobStorage }, world.env);
  }

  idFromName(name: string) {
    return { name };
  }

  get() {
    return {
      fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        this.calls.push({ path, body: await request.clone().json() as never });
        await this.before(path);
        if (this.failing.has(path)) return new Response('failed', { status: 500 });
        return this.object.fetch(request);
      },
    };
  }
}

let world: World;
let hub: Hub;
let job: LanguageJob;

beforeEach(async () => {
  world = new World();
  await world.enable();
  world.files.set('.nvmrc', 'v24.1.0\n');
  hub = new Hub(world);
  world.env.LANGUAGE_MATCH = hub;
  job = new LanguageJob({ storage: world.storage as unknown as LanguageJobStorage }, world.env);
  world.answers.set(`GET /repos/${REPO}`, () => new Response('down', { status: 500 }));
});

const entry = (key = 'queue:10') => world.storage.data.get(key) as { pending?: boolean; unreported?: boolean; wakes: number } | undefined;

/** Runs the alarms of `job` until none is set; a throw leaves the alarm for the next round. */
async function run(): Promise<void> {
  for (let at = 0; at < 100 && world.storage.alarm !== null; at += 1) {
    world.storage.alarm = null;
    try {
      await job.alarm();
    } catch {
      world.storage.alarm = Date.now();
    }
  }
}

/** Gets the check one failure away from giving up. */
async function nearGiveUp(): Promise<void> {
  await world.wake();
  for (let at = 0; at < MAX_TRIES; at += 1) {
    world.storage.alarm = null;
    await job.alarm().catch(() => {});
    if (entry()?.pending) break;
  }
}

test('a check that gives up is reported to the matching object by installation and repository id, and marked as reported', async () => {
  await world.wake();
  await run();
  assert.deepEqual(hub.calls.map(({ path, body }) => [path, body]), [['/pending', { installationId: 1, repositories: [10] }]]);
  assert.equal(entry()?.pending, true);
  assert.equal(entry()?.unreported, undefined);
  assert.deepEqual([...hub.storage.data.keys()], ['pending:1:10']);
  assert.deepEqual(Object.keys(hub.storage.data.get('pending:1:10') as object).sort(), ['at', 'stamp']);
});

test('a report that failed is sent at the next alarm, and a wake that re-queues the check drops its pending marks', async () => {
  hub.failing.add('/pending');
  await world.wake();
  await run();
  assert.equal(entry()?.pending, true);
  assert.equal(entry()?.unreported, true);
  assert.ok(world.reasons().includes('language-pending-unreported'));

  hub.failing.clear();
  world.storage.alarm = Date.now();
  await run();
  assert.equal(entry()?.unreported, undefined);
  assert.deepEqual([...hub.storage.data.keys()], ['pending:1:10']);

  hub.failing.add('/pending');
  world.storage.data.set('queue:10', { ...entry(), unreported: true });
  await world.wake([]);
  assert.equal(entry()?.pending, undefined);
  assert.equal(entry()?.unreported, undefined);
});

test('an empty wake of an installation with nothing pending writes nothing and sets no alarm', async () => {
  const empty = new World();
  assert.equal((await empty.wake([])).status, 202);
  assert.equal(empty.storage.data.size, 0);
  assert.equal(empty.storage.alarm, null);
});

test('a drop takes the matching object out before deleting, and a matching object that fails keeps everything and answers 500', async () => {
  await world.wake();
  await run();
  const drop = (repositories: unknown) => job.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories, installationId: 1 }) }));
  hub.failing.add('/drop');
  assert.equal((await drop('all')).status, 500);
  assert.equal(entry()?.pending, true);
  assert.equal(world.storage.data.has('installation'), true);
  assert.equal(hub.storage.data.has('pending:1:10'), true);

  hub.failing.clear();
  assert.equal((await drop([10])).status, 200);
  assert.deepEqual(hub.calls.at(-1), { path: '/drop', body: { installationId: 1, scope: [10] } });
  assert.equal(entry(), undefined);
  assert.equal(hub.storage.data.has('pending:1:10'), false);

  await world.wake();
  await run();
  assert.equal((await drop('all')).status, 200);
  assert.equal(world.storage.data.size, 0);
  assert.equal(hub.storage.data.size, 0);

  // Without the stored installation id and without one in the body, there is nothing to take out.
  assert.equal((await job.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: 'all' }) }))).status, 200);
});

test('an uninstall that arrives while a give-up is being reported waits for the report, then nothing of the installation is left', async () => {
  await nearGiveUp();
  world.storage.data.clear();
  await world.wake();
  for (let at = 0; at < MAX_TRIES - 1; at += 1) {
    world.storage.alarm = null;
    await job.alarm().catch(() => {});
  }
  let release = () => {};
  let reachedReport = false;
  hub.before = async (path) => {
    if (path === '/pending') {
      reachedReport = true;
      await new Promise<void>((resolve) => void (release = resolve));
    }
  };
  world.storage.alarm = null;
  const last = job.alarm();
  for (let wait = 0; wait < 20000 && !reachedReport; wait += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(reachedReport);
  let dropped = false;
  const drop = job.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: 'all', installationId: 1 }) })).then(() => void (dropped = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dropped, false);
  release();
  await Promise.all([last, drop]);
  assert.deepEqual([...hub.storage.data.keys()], []);
  assert.equal(world.storage.data.size, 0);

  // The next retry pass has nothing to wake.
  hub.before = async () => {};
  hub.calls = [];
  world.jobs.commands.length = 0;
  await hub.object.fetch(new Request('https://match.internal/poke', { method: 'POST', body: '{}' }));
  assert.deepEqual(world.jobs.commands, []);
});

test('a give-up after a removal started marks nothing pending and reports nothing, for all and for listed repositories', async () => {
  for (const scope of ['all', [10]] as const) {
    world.storage.data.clear();
    hub.storage.data.clear();
    hub.calls = [];
    await world.wake();
    for (let at = 0; at < MAX_TRIES - 1; at += 1) {
      world.storage.alarm = null;
      await job.alarm().catch(() => {});
    }
    let release = () => {};
    hub.before = async (path) => {
      if (path === '/drop') await new Promise<void>((resolve) => void (release = resolve));
    };
    const drop = job.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: scope, installationId: 1 }) }));
    for (let wait = 0; wait < 20000 && hub.calls.length === 0; wait += 1) await new Promise((resolve) => setImmediate(resolve));
    world.storage.alarm = null;
    await job.alarm().catch(() => {});
    release();
    await drop;
    hub.before = async () => {};
    assert.deepEqual(hub.calls.map(({ path }) => path), ['/drop']);
    assert.equal(entry(), undefined);
    assert.equal(hub.storage.data.size, 0);
  }
});

test('a report leaves out the repositories being dropped, and reports the others', async () => {
  world.storage.data.set('installation', 1);
  const base = { fullName: REPO, wakes: 1, queuedAt: '2026-12-22T00:00:00.000Z', pending: true, unreported: true };
  world.storage.data.set('queue:10', base);
  world.storage.data.set('queue:11', { ...base, fullName: 'Acme/two' });
  let release = () => {};
  hub.before = async (path) => {
    if (path === '/drop') await new Promise<void>((resolve) => void (release = resolve));
  };
  const drop = job.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: [10], installationId: 1 }) }));
  for (let wait = 0; wait < 20000 && hub.calls.length === 0; wait += 1) await new Promise((resolve) => setImmediate(resolve));
  world.storage.alarm = null;
  await job.alarm();
  release();
  await drop;
  const reported = hub.calls.filter(({ path }) => path === '/pending').map(({ body }) => body.repositories);
  assert.deepEqual(reported, [[11]]);
  assert.equal(entry('queue:11')?.unreported, undefined);
});

test('the helpers do nothing without the binding, and a failed poke is logged', async () => {
  await pokeMatching({});
  await dropLanguageChecks(undefined, 1, 'all');
  hub.failing.add('/poke');
  await pokeMatching(world.env);
  assert.ok(world.reasons().includes('matching-unreachable'));
  world.jobs.failing.add('start');
  await assert.rejects(dropLanguageChecks(world.jobs as never, 1, 'all'));
});

test('a removal that arrives while a report fails still goes on and deletes', async () => {
  await world.wake();
  for (let at = 0; at < MAX_TRIES - 1; at += 1) {
    world.storage.alarm = null;
    await job.alarm().catch(() => {});
  }
  let release = () => {};
  let reached = false;
  hub.failing.add('/pending');
  hub.before = async (path) => {
    if (path === '/pending') {
      reached = true;
      await new Promise<void>((resolve) => void (release = resolve));
    }
  };
  world.storage.alarm = null;
  const last = job.alarm().catch(() => {});
  for (let wait = 0; wait < 20000 && !reached; wait += 1) await new Promise((resolve) => setImmediate(resolve));
  const drop = job.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: 'all', installationId: 1 }) }));
  // Another alarm meanwhile shares the report under way.
  world.storage.alarm = null;
  const second = job.alarm().catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([last, second]);
  assert.equal((await drop).status, 200);
  assert.equal(world.storage.data.size, 0);
});
