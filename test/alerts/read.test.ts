/*
 * The read of the alerts that are open when a function starts to apply: from the start record and
 * the installation object's alarm, through the job's read step, to the request.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_BODY } from '../../src/filing/types.ts';
import { setPause, turnOff, type AlertFunction } from '../../src/settings/store.ts';
import { payload, pull, REPO, SETTER, sha, World } from './helpers.ts';

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const make = (name: AlertFunction = 'dependabot') => new World(name);
const key = (world: World) => `alert-scan:${world.function}:10`;
const scan = (world: World) => world.objects.storage(1).data.get(key(world)) as Record<string, unknown> | undefined;
const isList = ({ call }: { call: string }) => /alerts$/.test(call) && call.startsWith('GET /repos/');
const tokens = (world: World) => world.calls.filter(({ call }) => call.endsWith('/access_tokens')).map(({ body }) => JSON.parse(body) as { permissions: object });

/** Turns the function on, wakes its job as the alarm does, and runs it. */
async function start(world: World) {
  await world.enable(10, true);
  await world.wake();
  return world.run();
}

/** Any event of the repository, which pokes the pending reads. */
const poke = (world: World) => world.event('push', { installation: { id: 1 }, repository: { id: 10, full_name: REPO } });

const entries = (text: string | undefined) => [...(text ?? '').matchAll(/- Alert (\d+):/g)].map(([, number]) => Number(number));

test('the open alerts are read when the function is turned on, and filed for the owner in one request', async () => {
  const world = make();
  world.listed([1, 2, 3]);
  await world.enable(10, true);
  assert.deepEqual(scan(world), { state: 'start', installationId: 1, fullName: REPO });
  assert.notEqual(world.objects.storage(1).alarm, null);
  await world.wake();
  assert.equal(scan(world)?.woken, true);
  const steps = await world.run();
  assert.ok(steps.every((count) => count < 50));
  const [request] = world.requests();
  assert.equal(world.requests().length, 1);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.deepEqual(entries(request?.body), [1, 2, 3]);
  assert.deepEqual(scan(world), { state: 'done' });
  assert.deepEqual(world.record(2), { state: 'filed', version: 'none' });
  assert.equal(world.storage.data.size, 0);
  // The read has a token of its own, and the filing ones keep the permissions they always had.
  assert.deepEqual(tokens(world).map(({ permissions }) => permissions).filter((permissions) => 'vulnerability_alerts' in permissions), [{ vulnerability_alerts: 'read' }]);
  assert.ok(tokens(world).every(({ permissions }) => 'vulnerability_alerts' in permissions || 'issues' in permissions));
  assert.ok(world.reasons().includes('alerts-read'));
  // Nothing is read again, at the next event or by a start that finds nothing due.
  const lists = world.calls.filter(isList).length;
  await poke(world);
  assert.equal(world.calls.filter(isList).length, lists);
});

test('CodeQL alerts of any commit go in one batch to the owner, with the filters of the webhook', async () => {
  const world = make('codeql');
  world.pulls.set(sha(1), [pull(5)]);
  world.listed(Array.from({ length: 29 }, (_, at) => at + 1), (number) => ({
    most_recent_instance: { ref: 'refs/heads/main', commit_sha: sha(number), location: { path: 'src/db.ts', start_line: 7 } },
    ...(number === 26 ? { tool: { name: 'Scorecard' } } : {}),
    ...(number === 27 ? { dismissed_at: '2026-12-01T00:00:00Z', state: 'dismissed' } : {}),
    ...(number === 28 ? { state: 'fixed' } : {}),
    ...(number === 29 ? { number: 0 } : {}),
  }));
  await start(world);
  const [request] = world.requests();
  assert.deepEqual(entries(request?.body), Array.from({ length: 25 }, (_, at) => at + 1));
  assert.deepEqual(request?.assignees, ['alice']);
  assert.equal(world.calls.some(({ call }) => call.includes('/pulls')), false);
  assert.equal(world.calls.filter(isList).length, 1);
  assert.deepEqual(tokens(world).map(({ permissions }) => permissions)[1], { security_events: 'read' });
  assert.equal(world.writes().length, 1);
});

test('an alert with a record is not filed again by the read, and a webhook alert stays one', async () => {
  const world = make('codeql');
  world.listed([1, 2, 3, 4]);
  const data = world.objects.storage(1).data;
  data.set('alert:codeql:10:1', { state: 'filed', version: sha(9) });
  data.set('alert:codeql:10:2', { state: 'dismissed' });
  data.set('alert:codeql:10:3', { state: 'waiting', version: sha(1), alert: { number: 3, url: null, rule: null, severity: null, path: null, line: null, commit: sha(1) }, storedAt: '2026-12-01T00:00:00.000Z' });
  await start(world);
  const [request] = world.requests();
  // The webhook alert is filed first, on its own, with the search for its Issue.
  assert.deepEqual(entries(request?.body), [3]);
  assert.deepEqual(entries(request?.comments[0]?.body), [4]);
  assert.ok(world.calls.some(({ call }) => call.includes('/pulls')));
  assert.deepEqual([world.record(1), world.record(2)], [{ state: 'filed', version: sha(9) }, { state: 'dismissed' }]);
});

test('pages are followed by the cursor, a few in each alarm', async () => {
  const world = make();
  world.pageSize = 1;
  world.listed([1, 2, 3, 4, 5, 6, 7]);
  const steps = await start(world);
  assert.ok(steps.every((count) => count < 50));
  assert.equal(world.calls.filter(isList).length, 7);
  assert.equal(tokens(world).filter(({ permissions }) => 'vulnerability_alerts' in permissions).length, 2);
  assert.deepEqual(entries(world.requests()[0]?.body), [1, 2, 3, 4, 5, 6, 7]);
});

test('a batch of read alerts is bounded by the size of the text alone', async () => {
  const world = make();
  world.listed(Array.from({ length: 200 }, (_, at) => at + 1), () => ({
    dependency: { package: { name: 'p'.repeat(400), ecosystem: 'npm' }, manifest_path: 'm'.repeat(450) },
  }));
  world.pageSize = 40;
  await start(world);
  const [request] = world.requests();
  const lists = [request?.body, ...(request?.comments.map(({ body }) => body) ?? [])];
  assert.ok(entries(lists[0]).length > 20);
  assert.ok(lists.every((text) => (text?.length ?? 0) < MAX_BODY));
  assert.deepEqual(lists.flatMap(entries).sort((a, b) => a - b), Array.from({ length: 200 }, (_, at) => at + 1));
  assert.deepEqual(scan(world), { state: 'done' });
});

test('a webhook alert that arrives during the read is filed apart from the read alerts', async () => {
  const world = make('codeql');
  world.listed([1, 2]);
  await world.enable(10, true);
  await world.deliver(payload({ number: 9 }));
  await world.run();
  const [request] = world.requests();
  assert.deepEqual(entries(request?.body), [9]);
  assert.deepEqual(entries(request?.comments[0]?.body), [1, 2]);
});

test('a failed read stays pending and is tried again at a later event after an hour', async () => {
  const world = make();
  world.listed([1]);
  world.listStatus = 500;
  await start(world);
  assert.ok(world.reasons().includes('alerts-retried') && world.reasons().includes('alerts-given-up'));
  assert.equal(scan(world)?.state, 'pending');
  assert.equal(world.requests().length, 0);
  const wakes = world.jobs.commands.length;
  world.listStatus = null;
  await poke(world);
  assert.equal(world.jobs.commands.length, wakes);
  world.objects.storage(1).data.set(key(world), { ...scan(world), triedAt: ago(HOUR + 1000) });
  await poke(world);
  await world.run();
  assert.equal(world.jobs.commands.length, wakes + 1);
  assert.deepEqual(entries(world.requests()[0]?.body), [1]);
  assert.deepEqual(scan(world), { state: 'done' });
});

test('a repository that was on before has no record, and is read at its next event', async () => {
  const world = make();
  world.listed([1]);
  await world.enable();
  world.objects.storage(1).data.delete(key(world));
  await poke(world);
  await world.run();
  assert.deepEqual(entries(world.requests()[0]?.body), [1]);
  assert.deepEqual(scan(world), { state: 'done' });
});

test('a list or a read token that GitHub refuses leaves the read pending', async () => {
  for (const status of [403, 404, 422]) {
    const world = make();
    world.listed([1]);
    world.listStatus = status;
    await start(world);
    assert.equal(scan(world)?.state, 'pending');
    assert.ok(world.reasons().includes('alerts-read-unavailable'));
  }
  for (const [name, permission] of [['dependabot', 'vulnerability_alerts'], ['codeql', 'security_events']] as const) {
    const world = make(name);
    world.listed([1]);
    world.refused.set(permission, 422);
    await start(world);
    assert.equal(scan(world)?.state, 'pending');
    assert.ok(world.reasons().includes('alerts-read-unavailable'));
    assert.equal(world.calls.filter(isList).length, 0);
  }
  const world = make();
  world.refused.set('vulnerability_alerts', 500);
  await start(world);
  assert.ok(world.reasons().includes('alerts-given-up'));
  assert.equal(scan(world)?.state, 'pending');
});

test('a repository that left the installation keeps no record of the read', async () => {
  const world = make();
  world.listed([1]);
  await world.enable(10, true);
  const [installation] = world.github.installations;
  (installation as { repositories: unknown[] }).repositories = [];
  await world.wake();
  await world.run();
  assert.ok(world.reasons().includes('alerts-read-gone'));
  assert.equal(scan(world), undefined);
  assert.equal(world.calls.filter(isList).length, 0);
  assert.deepEqual(world.objects.keys(1).filter((name) => name.startsWith('alert')), []);
});

test('a check that cannot finish gives up, and releases a record the claim made from nothing', async () => {
  const world = make();
  await world.enable();
  world.objects.storage(1).data.delete(key(world));
  world.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 500 }));
  await poke(world);
  await world.run();
  assert.ok(world.reasons().includes('alerts-given-up'));
  assert.equal(scan(world), undefined);

  // A record that existed before the claim stays.
  const kept = make();
  await kept.enable(10, true);
  kept.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 500 }));
  await kept.wake();
  await kept.run();
  assert.equal(scan(kept)?.state, 'pending');

  // A release that fails leaves it for the next event.
  const stuck = make();
  await stuck.enable();
  stuck.objects.storage(1).data.delete(key(stuck));
  stuck.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 500 }));
  stuck.objects.failing.add('1 release-alert-scan');
  await poke(stuck);
  await stuck.run();
  assert.equal(scan(stuck)?.state, 'pending');
});

test('a step that runs again claims with the same stamp and keeps what the claim answered', async () => {
  const world = make();
  world.listed([1]);
  await world.enable();
  world.objects.storage(1).data.delete(key(world));
  let mints = 0;
  // The first call to mint a token is sent four times before it fails.
  world.answers.set('POST /app/installations/1/access_tokens', () => (++mints <= 4
    ? Response.json({}, { status: 500 })
    : Response.json({ token: 'token' }, { status: 201 })));
  await poke(world);
  await world.run();
  assert.ok(world.reasons().includes('alerts-retried'));
  assert.deepEqual(entries(world.requests()[0]?.body), [1]);
  assert.deepEqual(scan(world), { state: 'done' });
});

test('a read that is overtaken by a turn-off, a pause or another start writes nothing more', async () => {
  const off = make();
  off.listed([1, 2]);
  off.objects.before = async (_, command) => {
    if (command === 'raise-read-alerts') {
      off.objects.before = async () => {};
      await turnOff(1, off.objects.store(), { id: 10, fullName: REPO }, 'dependabot', SETTER);
    }
  };
  await start(off);
  assert.ok(off.reasons().includes('alerts-read-stale'));
  assert.deepEqual(off.objects.keys(1).filter((name) => name.startsWith('alert')), []);
  assert.equal(off.requests().length, 0);

  const paused = make();
  paused.listed([1, 2]);
  paused.pageSize = 1;
  paused.objects.before = async (_, command) => {
    if (command === 'raise-read-alerts') {
      paused.objects.before = async () => {};
      await setPause(1, paused.objects.store(), 'dependabot', 10, 5);
    }
  };
  await start(paused);
  assert.ok(paused.reasons().includes('alerts-read-stale'));
  assert.equal(scan(paused)?.state, 'pending');
  assert.equal(paused.requests().length, 0);
});

test('a read that finds its record claimed by another read goes on to the alerts that wait', async () => {
  const world = make();
  world.listed([1]);
  world.objects.before = async (_, command) => {
    if (command !== 'claim-alert-scan') return;
    world.objects.before = async () => {};
    world.objects.storage(1).data.set(key(world), { state: 'pending', stamp: 'other', triedAt: new Date().toISOString() });
  };
  await start(world);
  assert.equal(world.calls.filter(isList).length, 0);
  assert.equal(scan(world)?.state, 'pending');
});

test('a paused function with no waiting alert resumes when the pending read finds its owner admin', async () => {
  const world = make();
  world.listed([1]);
  await world.enable(10, true);
  await setPause(1, world.objects.store(), 'dependabot', 10, 5);
  assert.equal(scan(world)?.state, 'pending');
  world.objects.storage(1).data.set(key(world), { ...scan(world), triedAt: ago(HOUR + 1000) });
  await poke(world);
  await world.run();
  assert.equal(world.objects.storage(1).data.has('paused:dependabot:10'), false);
  assert.deepEqual(entries(world.requests()[0]?.body), [1]);
  assert.deepEqual(scan(world), { state: 'done' });
});

test('a paused function stays paused while its owner is not admin, and the read stays pending', async () => {
  const world = make();
  world.listed([1]);
  await world.enable(10, true);
  await setPause(1, world.objects.store(), 'dependabot', 10, 5);
  world.objects.storage(1).data.set(key(world), { ...scan(world), triedAt: ago(HOUR + 1000) });
  const permission = `GET /repos/${REPO}/collaborators/alice/permission`;
  world.github.answers.set(permission, () => Response.json({ permission: 'read', user: { id: 5 } }));
  await poke(world);
  await world.run();
  assert.ok(world.reasons().includes('alerts-setting-inactive'));
  assert.equal(world.objects.storage(1).data.has('paused:dependabot:10'), true);
  assert.equal(scan(world)?.state, 'pending');
  assert.equal(world.calls.filter(isList).length, 0);

  // A permission that cannot be read fails the step.
  world.objects.storage(1).data.set(key(world), { ...scan(world), triedAt: ago(HOUR + 1000) });
  world.github.answers.set(permission, () => Response.json({}, { status: 500 }));
  await poke(world);
  await world.run();
  assert.ok(world.reasons().includes('alerts-given-up'));
  assert.equal(world.objects.storage(1).data.has('paused:dependabot:10'), true);
});

test('without the job binding or the installation object nothing is woken at an event', async () => {
  const world = make();
  await world.enable(10, true);
  assert.deepEqual(await world.event('push', { installation: { id: 1 }, repository: { id: 10 } }, { ...world.env, ALERT_JOB: undefined }), [200, 'ignored']);
  assert.equal(world.jobs.commands.length, 0);
});
