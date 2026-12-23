import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { MAX_TRIES } from '../../src/filing/job.ts';
import { Match, repo } from './match-helpers.ts';

let world: Match;

beforeEach(() => {
  mock.restoreAll();
  world = new Match();
});

const sweepOf = () => world.get<{ installations: number[]; done: number[]; current: { installationId: number; page: number } | null; relist: boolean; page: number }>('sweep');

test('no match starts when the sequence is not above the matched one, one starts when it is, and a failed read starts none', async () => {
  world.sequence = 0;
  assert.equal((await world.poke()).status, 202);
  assert.equal(world.keys().length, 0);
  assert.equal(world.storage.alarm, null);

  world.sequence = null;
  await world.poke();
  assert.equal(world.keys().length, 0);
  assert.ok(world.reasons().includes('matching-sequence-unreadable'));

  world.sequence = 3;
  await world.poke();
  assert.deepEqual(world.keys(), ['sweep']);
  assert.notEqual(world.storage.alarm, null);
  assert.ok(world.reasons().includes('matching-started'));
  world.storage.data.set('matched', 3);
  world.storage.data.delete('sweep');
  await world.poke();
  assert.deepEqual(world.keys(), ['matched']);
});

test('a match without the release binding or with an unusable sequence starts nothing', async () => {
  delete (world.env as { LANGUAGE_RELEASES?: unknown }).LANGUAGE_RELEASES;
  await world.poke();
  assert.equal(world.keys().length, 0);
  (world.sequence as unknown) = 'x';
  world.restart();
  assert.equal(world.keys().length, 0);
});

test('a match walks installations and repositories, wakes only repositories with the function on, and writes matched', async () => {
  const many = Array.from({ length: 150 }, (_, at) => repo(1000 + at, at === 120));
  world.installations = [
    { id: 1, repos: many },
    { id: 2, suspended_at: '2026-12-01T00:00:00Z', repos: [repo(5)] },
    { id: 3, gone: true, repos: [] },
    { id: 4, repos: [repo(40), { id: 41, full_name: 'bad name' }, { id: -1, full_name: 'Acme/x' }, repo(42)] },
  ];
  await world.enable(1, many[0] as never, many[100] as never, many[120] as never);
  await world.enable(4, repo(40));
  await world.poke();
  await world.drain();

  assert.deepEqual(world.wakes.map(({ installation, ids }) => [installation, ids]), [[1, [1000]], [1, [1100]], [4, [40]]]);
  assert.deepEqual(world.wakes[0]?.body, { installationId: 1, repositories: [{ id: 1000, fullName: 'Acme/r1000', account: null }] });
  assert.deepEqual(world.keys(), ['matched']);
  assert.equal(world.get('matched'), 1);
  assert.ok(world.reasons().includes('matching-installation-skipped'));
  assert.ok(world.reasons().includes('matching-installation-gone'));
  assert.ok(world.reasons().includes('matching-finished'));
  // The token asks for metadata only, and nothing sensitive reaches the log.
  assert.ok(!world.output.mock.calls.some((call) => String(call.arguments[0]).includes('token-')));

  // The same sequence starts nothing, a newer one starts a second match.
  await world.poke();
  assert.deepEqual(world.keys(), ['matched']);
  world.sequence = 2;
  await world.poke();
  assert.deepEqual(world.keys(), ['matched', 'sweep']);
});

test('more than 100 installations are read in pages, and a step reads at most four pages of repositories', async () => {
  world.installations = Array.from({ length: 101 }, (_, at) => ({ id: at + 1, repos: [] }));
  world.installations[100] = { id: 101, repos: Array.from({ length: 520 }, (_, at) => repo(at + 1)) };
  await world.enable(101, repo(450), repo(520));
  await world.poke();
  await world.drain(300);
  assert.deepEqual(world.wakes.map(({ ids }) => ids), [[450], [520]]);
  const pages = world.calls.filter((call) => call === 'GET /installation/repositories');
  assert.equal(pages.length, 6 + 100);
  assert.equal(world.calls.filter((call) => call === 'GET /app/installations').length, 2);
  assert.equal(world.get('matched'), 1);
});

test('the installation in work is stored before the first outgoing call, and a step makes few subrequests', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }];
  await world.enable(1, repo(1));
  await world.poke();
  await world.drain(1);
  let seen: unknown;
  world.beforeGithub = async (route) => {
    if (route === 'POST /app/installations/1/access_tokens') seen = sweepOf()?.current;
  };
  const before = world.calls.length + world.objects.sent.length;
  await world.drain(1);
  assert.deepEqual(seen, { installationId: 1, page: 1 });
  assert.ok(world.calls.length + world.objects.sent.length - before <= 28);
});

test('a step that keeps failing stalls with its cursor, and the next poke resumes it', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }];
  await world.enable(1, repo(1));
  world.failing.add('GET /app/installations');
  await world.poke();
  assert.equal(await world.drain(), MAX_TRIES);
  assert.ok(world.reasons().includes('matching-stalled'));
  assert.equal(world.storage.alarm, null);
  assert.equal(world.keys('sweep').length, 1);
  assert.equal(world.wakes.length, 0);

  world.failing.clear();
  await world.poke();
  await world.drain();
  assert.deepEqual(world.wakes.map(({ ids }) => ids), [[1]]);
  assert.equal(world.get('matched'), 1);
});

test('a step stalled once more starts counting again, and unusable answers fail the step', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }];
  world.failing.add('POST /app/installations/1/access_tokens');
  await world.poke();
  await world.drain();
  assert.equal(world.storage.alarm, null);
  world.failing.clear();
  world.failing.add('GET /installation/repositories');
  await world.poke();
  await world.drain();
  assert.equal(world.storage.alarm, null);
  assert.equal(world.reasons().filter((reason) => reason === 'matching-stalled').length, 2);

  // A resumed match whose tries ran out stalls at once.
  world.storage.data.set('sweep', { ...world.get<object>('sweep'), tries: MAX_TRIES });
  world.storage.alarm = 1;
  await world.drain();
  assert.equal(world.reasons().filter((reason) => reason === 'matching-stalled').length, 3);
});

test('an unusable list answer is a failed step', async () => {
  world.installations = [{ id: 1, repos: [] }];
  const original = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === '/app/installations') return Response.json({ not: 'a list' });
    return original(url, init);
  });
  await world.poke();
  await world.drain();
  assert.equal(world.reasons().filter((reason) => reason === 'matching-step-retried').length, MAX_TRIES - 1);

  mock.restoreAll();
  world = new Match();
  world.installations = [{ id: 1, repos: [repo(1)] }];
  const real = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === '/installation/repositories') return Response.json({ nothing: true });
    return real(url, init);
  });
  await world.poke();
  await world.drain();
  assert.equal(world.reasons().filter((reason) => reason === 'matching-stalled').length, 1);
});

test('a check that failed is recorded with a new stamp on each report, and bad reports are refused', async () => {
  assert.equal((await world.pending(1, [10])).status, 202);
  const first = world.get<{ stamp: string }>('pending:1:10')?.stamp;
  await world.pending(1, [10, 11]);
  assert.notEqual(world.get<{ stamp: string }>('pending:1:10')?.stamp, first);
  assert.deepEqual(world.keys('pending:'), ['pending:1:10', 'pending:1:11']);
  assert.equal((await world.pending(0, [1])).status, 400);
  assert.equal((await world.pending(1, [0])).status, 400);
  assert.equal((await world.send('pending', { installationId: 1, repositories: 'x' })).status, 400);
  assert.equal((await world.send('drop', { installationId: 1, scope: 'x' })).status, 400);
  assert.equal((await world.send('drop', { installationId: 'x', scope: 'all' })).status, 400);
});

test('a retry pass wakes each installation with an empty list, deletes on success only, in batches of 40', async () => {
  world.sequence = 0;
  for (let id = 1; id <= 45; id += 1) await world.pending(id, [id * 10]);
  world.failingWakes.add(2);
  await world.poke();
  assert.notEqual(world.storage.alarm, null);
  assert.deepEqual(world.get('retry'), { after: 0, tries: 0 });
  await world.drain(1);
  assert.equal(world.wakes.length, 39);
  assert.ok(world.wakes.every(({ ids }) => ids.length === 0));
  assert.equal(world.keys('pending:').length, 6);
  assert.deepEqual(world.get('retry'), { after: 40, tries: 0 });
  await world.drain();
  assert.deepEqual(world.keys('pending:'), ['pending:2:20']);
  assert.equal(world.keys('retry').length, 0);
  assert.ok(world.reasons().includes('matching-retry-failed'));

  // The next event retries what stayed.
  world.failingWakes.clear();
  await world.poke();
  await world.drain();
  assert.deepEqual(world.keys(), []);
});

test('a report that lands while a retry pass awaits its wakes is kept for the next event', async () => {
  world.sequence = 0;
  await world.pending(1, [10]);
  await world.pending(2, [20]);
  await world.poke();
  const stamp = world.get<{ stamp: string }>('pending:1:10')?.stamp;
  world.beforeWake = async (installation) => {
    // While installation 2 is woken, installation 1's check failed again, and 2 got another failure.
    if (installation === 2) await world.pending(1, [10]);
    if (installation === 2) await world.pending(2, [21]);
  };
  await world.drain(1);
  assert.deepEqual(world.keys('pending:'), ['pending:1:10', 'pending:2:21']);
  assert.notEqual(world.get<{ stamp: string }>('pending:1:10')?.stamp, stamp);

  world.beforeWake = async () => {};
  world.wakes = [];
  await world.poke();
  await world.drain();
  assert.deepEqual(world.wakes.map(({ installation }) => installation), [1, 2]);
  assert.deepEqual(world.keys(), []);
});

test('a removal during a retry pass deletes its entries, and the pass writes nothing back', async () => {
  world.sequence = 0;
  await world.pending(1, [10]);
  await world.pending(2, [20]);
  await world.poke();
  world.beforeWake = async (installation) => {
    if (installation === 1) await world.drop(2, 'all');
  };
  await world.drain();
  assert.deepEqual(world.keys('pending:'), []);
  assert.deepEqual(world.wakes.map(({ installation }) => installation), [1]);
});

test('a removal with no step running takes the installation out of the match and asks for a new listing', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }, { id: 2, repos: [repo(2)] }, { id: 3, repos: [repo(3)] }];
  await world.enable(1, repo(1));
  await world.poke();
  await world.drain(2);
  assert.deepEqual(sweepOf()?.installations, [2, 3]);
  await world.pending(2, [20]);
  await world.pending(2, [21]);
  await world.drop(2, [20]);
  assert.deepEqual(world.keys('pending:'), ['pending:2:21']);
  await world.drop(2, 'all');
  assert.deepEqual(world.keys('pending:'), []);
  const sweep = sweepOf();
  assert.deepEqual(sweep?.installations, [3]);
  assert.equal(sweep?.relist, true);
});

test('a removal of repositories resets the page of the installation in work, and a relist skips finished installations', async () => {
  world.sequence = 1;
  world.installations = [{ id: 1, repos: Array.from({ length: 300 }, (_, at) => repo(at + 1)) }];
  await world.enable(1, repo(300));
  world.storage.data.set('sweep', { sequence: 1, page: 2, installations: [], done: [], current: { installationId: 1, page: 3 }, relist: false, last: true, tries: 0 });
  await world.drop(1, [1]);
  assert.equal(sweepOf()?.current?.page, 1);
  await world.drop(9, [1]);
  assert.equal(sweepOf()?.current?.page, 1);
  await world.drop(7, 'all');
  assert.equal(sweepOf()?.relist, true);
  await world.drop(1, 'all');
  assert.equal(sweepOf()?.current, null);
  world.storage.data.set('sweep', { ...sweepOf(), installations: [], done: [], current: { installationId: 1, page: 3 }, relist: true });

  world.installations.push({ id: 7, repos: [] }, { id: 8, repos: [repo(80)] });
  await world.enable(8, repo(80));
  world.storage.alarm = 1;
  await world.drain();
  // The installation 1 was done by the match; the relist reads 7 and 8, never 1 again.
  assert.deepEqual(world.wakes.map(({ installation }) => installation), [1, 8]);
  assert.equal(world.get('matched'), 1);
});

test('a removal that lands while a repositories step awaits GitHub leaves no trace and sends no further wake', async () => {
  world.installations = [{ id: 1, repos: Array.from({ length: 250 }, (_, at) => repo(at + 1)) }, { id: 2, repos: [repo(500)] }];
  await world.enable(1, repo(1), repo(250));
  await world.enable(2, repo(500));
  await world.poke();
  await world.drain(1);
  let dropped = false;
  world.beforeGithub = async (route) => {
    if (route === 'GET /installation/repositories' && !dropped) {
      dropped = true;
      world.installations.shift();
      assert.equal((await world.drop(1, 'all')).status, 200);
    }
  };
  await world.drain(1);
  assert.equal(sweepOf()?.current, null);
  assert.ok(!sweepOf()?.installations.includes(1));
  assert.ok(!sweepOf()?.done.includes(1));
  assert.equal(sweepOf()?.relist, true);
  assert.equal(world.keys('dropped:').length, 0);
  assert.deepEqual(world.wakes, []);
  world.beforeGithub = async () => {};
  await world.drain();
  assert.deepEqual(world.wakes.map(({ installation }) => installation), [2]);
});

test('a removal of repositories during a step leaves them out of the wake and keeps the page at one', async () => {
  world.installations = [{ id: 1, repos: Array.from({ length: 150 }, (_, at) => repo(at + 1)) }];
  await world.enable(1, repo(1), repo(2), repo(150));
  await world.poke();
  await world.drain(1);
  let dropped = false;
  world.beforeGithub = async (route) => {
    if (route === 'GET /installation/repositories' && !dropped) {
      dropped = true;
      world.installations[0]?.repos.shift();
      await world.drop(1, [1]);
    }
  };
  await world.drain(1);
  // The first page was read before the removal, so repository 1 is left out of its wake, and the installation starts again at page 1.
  assert.deepEqual(world.wakes.flatMap(({ ids }) => ids), [2, 150]);
  assert.equal(sweepOf()?.current?.page, 1);
  world.beforeGithub = async () => {};
  await world.drain();
  assert.deepEqual(world.wakes.flatMap(({ ids }) => ids), [2, 150, 2, 150]);
});

test('a removal during the installations step keeps the listed id out of the match', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }, { id: 2, repos: [repo(2)] }];
  await world.enable(1, repo(1));
  await world.enable(2, repo(2));
  await world.poke();
  world.beforeGithub = async (route) => {
    if (route === 'GET /app/installations') await world.drop(1, 'all');
  };
  await world.drain(1);
  assert.deepEqual(sweepOf()?.installations, [2]);
  assert.equal(sweepOf()?.relist, true);
  world.beforeGithub = async () => {};
  await world.drain();
  assert.deepEqual(world.wakes.map(({ installation }) => installation), [2, 1]);
});

test('a removal waits for the wake of its installation that is already on its way', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }];
  await world.enable(1, repo(1));
  await world.poke();
  await world.drain(1);
  const order: string[] = [];
  let release = () => {};
  world.beforeWake = async () => {
    order.push('wake started');
    await new Promise<void>((resolve) => void (release = resolve));
    order.push('wake done');
  };
  const step = world.drain(1);
  for (let wait = 0; wait < 20000 && !order.length; wait += 1) await new Promise((resolve) => setImmediate(resolve));
  const answered = world.drop(1, 'all').then(() => order.push('drop answered'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['wake started']);
  release();
  await Promise.all([step, answered]);
  assert.deepEqual(order, ['wake started', 'wake done', 'drop answered']);
  assert.equal(world.keys('dropped:').length, 0);
});

test('removal keys left by a step that threw are folded by the next step, and a stray one is deleted by the poke', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }, { id: 2, repos: [repo(2)] }];
  await world.enable(2, repo(2));
  await world.poke();
  await world.drain(1);
  world.storage.data.set('dropped:1:1-0', { installationId: 1, scope: 'all' });
  world.restart();
  await world.drain();
  assert.deepEqual(world.wakes.map(({ installation }) => installation), [2]);
  assert.equal(world.keys('dropped:').length, 0);

  world.storage.data.set('dropped:1:1-1', { installationId: 1, scope: 'all' });
  world.sequence = 1;
  await world.poke();
  assert.equal(world.keys('dropped:').length, 0);
  // With no match and no retry, an alarm that fires does nothing.
  world.storage.alarm = 1;
  await world.drain();
  world.storage.data.set('dropped:1:1-2', { installationId: 1, scope: 'all' });
  world.storage.alarm = 1;
  await world.drain();
  assert.equal(world.keys('dropped:').length, 0);
});

test('the poke resumes a match whose alarm was lost, and does not set a second alarm', async () => {
  world.installations = [{ id: 1, repos: [] }];
  await world.poke();
  world.storage.alarm = null;
  await world.poke();
  assert.notEqual(world.storage.alarm, null);
  const alarms = world.storage.alarm;
  await world.poke();
  assert.equal(world.storage.alarm, alarms);
});

test('a removal that waits for a wake that then fails still answers, and the step is tried again', async () => {
  world.installations = [{ id: 1, repos: [repo(1)] }];
  await world.enable(1, repo(1));
  await world.poke();
  await world.drain(1);
  let release = () => {};
  let started = false;
  world.beforeWake = async () => {
    started = true;
    await new Promise<void>((resolve) => void (release = resolve));
  };
  world.failingWakes.add(1);
  const step = world.drain(1);
  for (let wait = 0; wait < 20000 && !started; wait += 1) await new Promise((resolve) => setImmediate(resolve));
  const answered = world.drop(1, 'all');
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal((await answered).status, 200);
  await step;
  assert.ok(world.reasons().includes('matching-step-retried'));
});

test('a match without the App credentials fails its step and stalls', async () => {
  delete (world.env as { GITHUB_APP_ID?: string }).GITHUB_APP_ID;
  world.installations = [{ id: 1, repos: [] }];
  await world.poke();
  await world.drain();
  assert.equal(world.calls.length, 0);
  assert.ok(world.reasons().includes('matching-stalled'));
});
