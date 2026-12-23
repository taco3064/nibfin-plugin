import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, mock } from 'node:test';

import type { Env } from '../../src/index.ts';
import { pokeMatching } from '../../src/languages/progress.ts';
import { checkReleases } from '../../src/releases/check.ts';
import { removeData } from '../../src/settings/removal.ts';
import { finishRemoval, putSection, recordUpgrade, turnOff, upgradeRaised } from '../../src/settings/store.ts';
import { wakeUpgradeCheck } from '../../src/upgrades/wake.ts';
import { cookie, send } from '../settings/fake.ts';
import { REPO, SETTER, World } from '../languages/helpers.ts';

let world: World;

beforeEach(() => {
  world = new World('language-upgrade');
  world.files.set('.nvmrc', '20');
  world.languages = [{
    language: 'node',
    readAt: '2026-12-22T00:00:00Z',
    candidates: [],
    support: [{ line: '24', end: '2028-04-30' }],
    targets: [{ line: '24', since: '2026-12-01T00:00:00Z', notice: 1 }],
    ends: [],
  }];
});

afterEach(() => mock.restoreAll());

const alice = { id: 5, login: 'alice', type: 'User' };
const records = () => world.objects.keys(1).filter((key) => key.startsWith('upgrade-raised:'));

test('the section is saved, turned off and taken over by function name, and saving queues the check', async () => {
  const form = { function: 'language-upgrade', installation: '1', repository: '10' };
  assert.equal((await send(world.env, '/settings/alerts', { form, cookie: await cookie() })).status, 303);
  assert.ok(world.storage.data.has('queue:10'));
  await world.run();
  assert.equal(world.gate.repo(REPO).length, 1);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);

  const page = await (await send(world.env, '/settings?installation=1')).text();
  const block = /Language version upgrades<\/span>.*?<\/details>/s.exec(page)?.[0] ?? '';
  assert.match(block, /data-slot="badge"[^>]*>On</);
  assert.ok(block.includes('name="function" value="language-upgrade"'));
  assert.ok(block.includes('Changing the choice'));
  assert.ok(block.includes('Notify. Owner: alice.'));
  assert.ok(!/R13\./.test(block));

  assert.equal((await send(world.env, '/settings/alerts/delete', { form, cookie: await cookie() })).status, 303);
  assert.deepEqual(records(), []);
  assert.match(/Language version upgrades<\/span>.*?<\/details>/s.exec(await (await send(world.env, '/settings?installation=1')).text())?.[0] ?? '', />Off</);

  world.jobs.failing.add('start');
  assert.equal((await send(world.env, '/settings/alerts', { form, cookie: await cookie() })).status, 500);
});

test('turning it off or removing the repository deletes the records, and a late record answers off', async () => {
  await world.enable();
  const store = world.objects.store();
  await recordUpgrade(1, store, 10, 'node', '24', ['20'], 7);
  await recordUpgrade(1, store, 10, 'node', '24', ['22'], 8);
  assert.deepEqual(await upgradeRaised(1, store, 10), { 'node:24': { at: (await upgradeRaised(1, store, 10))['node:24']?.at as string, request: 8, ends: ['20', '22'] } });
  await world.enable(11);
  await recordUpgrade(1, store, 11, 'node', '24', [], 9);
  await turnOff(1, store, { id: 10, fullName: REPO }, 'language-upgrade', SETTER);
  assert.deepEqual(records(), ['upgrade-raised:11:node:24']);
  assert.equal(await recordUpgrade(1, store, 10, 'node', '24', [], 7), 'off');
  assert.deepEqual(records(), ['upgrade-raised:11:node:24']);
  await finishRemoval(1, store, [11], [], [], []);
  assert.deepEqual(records(), []);
});

test('a removal drops the queued upgrade checks, and a job that cannot be reached fails it', async () => {
  await world.enable();
  await world.wake();
  await world.run();
  assert.equal(records().length, 1);
  world.jobs.failing.add('start');
  assert.equal((await removeData(world.objects, undefined, 1, [10], undefined, undefined, world.env.UPGRADE_JOB)).outcome, 'failed');
  world.jobs.failing.clear();
  assert.equal((await removeData(world.objects, undefined, 1, [10], undefined, undefined, world.env.UPGRADE_JOB)).outcome, 'deleted');
  assert.deepEqual(records(), []);
  assert.equal(world.storage.data.has('queue:10'), false);
});

test('an installation event queues the upgrade check, and a job that cannot take it fails the delivery', async () => {
  world.objects.storage(1).data.set('owner:10', alice);
  const created = { action: 'created', installation: { id: 1 }, sender: alice, repositories: [{ id: 10, full_name: REPO }] };
  assert.deepEqual(await world.deliver('installation', created), [200, 'recorded']);
  assert.ok(world.storage.data.has('queue:10'));
  await world.run();
  assert.equal(records().length, 1);

  world.jobs.failing.add('start');
  assert.deepEqual(await world.deliver('installation', created), [500, 'not queued']);
  assert.ok(world.reasons().includes('upgrade-check-unqueued'));
});

test('without the binding nothing is queued', async () => {
  const env = { ...world.env, UPGRADE_JOB: undefined } as Env;
  await wakeUpgradeCheck(env, 1, [{ id: 10, fullName: REPO }]);
  assert.equal(world.jobs.storages.size, 0);
});

test('every webhook pokes both matching objects after the release object, and an unreachable one is logged', async () => {
  const order: string[] = [];
  const object = (name: string, status = 202) => ({ idFromName: (n: string) => ({ n }), get: () => ({ fetch: async () => (order.push(name), new Response('x', { status })) }) });
  const logs: string[] = [];
  mock.method(console, 'log', (line: string) => logs.push(line));
  const env = { LANGUAGE_RELEASES: object('releases'), LANGUAGE_MATCH: object('language'), UPGRADE_MATCH: object('upgrade') } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  checkReleases(env, { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) } as never);
  await Promise.all(pending);
  assert.deepEqual(order, ['releases', 'language', 'upgrade']);

  await pokeMatching({ UPGRADE_MATCH: object('upgrade', 500) } as unknown as Env);
  assert.ok(logs.some((line) => line.includes('matching-unreachable')));
  await pokeMatching({} as Env);

  order.length = 0;
  checkReleases({ UPGRADE_MATCH: object('upgrade') } as unknown as Env, { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) } as never);
  await Promise.all(pending);
  assert.deepEqual(order, ['upgrade']);
  checkReleases({} as Env, { waitUntil: () => assert.fail('nothing to poke') } as never);
});

test('putting the section on a repository makes it on for its setter', async () => {
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', { setBy: SETTER, setAt: '2026-12-10T00:00:00.000Z' });
  await world.wake();
  await world.run();
  assert.deepEqual(world.gate.repo(REPO)[0]?.assignees, ['alice']);
});
