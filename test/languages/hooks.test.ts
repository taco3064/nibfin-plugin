import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { installed } from '../../src/routes/installation-events.ts';
import { LanguageReleases } from '../../src/releases/object.ts';
import type { LanguageData } from '../../src/releases/source.ts';
import { removeData } from '../../src/settings/removal.ts';
import { finishRemoval, recordLanguage } from '../../src/settings/store.ts';
import { cookie, send } from '../settings/fake.ts';
import { REPO, World } from './helpers.ts';

let world: World;

beforeEach(async () => {
  world = new World();
  world.files.set('.nvmrc', '24.1.0');
});

const alice = { id: 5, login: 'alice', type: 'User' };
const repository = (id: number, full_name: unknown = `Acme/r${id}`) => ({ id, full_name });

test('an installation and an added repository queue the repositories the event names', async () => {
  world.objects.storage(1).data.set('owner:10', alice);
  const created = { action: 'created', installation: { id: 1 }, sender: alice, repositories: [repository(10, REPO), repository(0), repository(12, 'bad name'), { full_name: 'a/b' }] };
  assert.deepEqual(await world.deliver('installation', created), [200, 'recorded']);
  assert.deepEqual([...world.storage.data.keys()].sort(), ['installation', 'queue:10']);
  assert.ok(world.reasons().includes('language-check-skipped'));
  assert.equal(world.storage.alarm !== null, true);
  await world.run();
  assert.equal(world.requests().length, 1);

  const added = { action: 'added', installation: { id: 1 }, sender: alice, repositories_added: [repository(13)] };
  assert.deepEqual(await world.deliver('installation_repositories', added), [200, 'recorded']);
  assert.ok(world.storage.data.has('queue:13'));
});

test('an event without repositories queues nothing, and one the job cannot take is answered 500', async () => {
  assert.deepEqual(await world.deliver('installation', { action: 'created', installation: { id: 1 }, sender: alice }), [200, 'recorded']);
  assert.equal(installed('installation', { action: 'created', installation: { id: 1 }, sender: alice, repositories: 'x' })?.checks.length, 0);
  world.jobs.failing.add('start');
  const created = { action: 'created', installation: { id: 1 }, sender: alice, repositories: [repository(10, REPO)] };
  assert.deepEqual(await world.deliver('installation', created), [500, 'not queued']);
  assert.ok(world.reasons().includes('language-check-unqueued'));
});

test('turning the function on, confirming or taking it over queues the check; a failed queue shows the error page', async () => {
  const form = { function: 'language', installation: '1', repository: '10' };
  assert.equal((await send(world.env, '/settings/alerts', { form, cookie: await cookie() })).status, 303);
  assert.ok(world.storage.data.has('queue:10'));
  await world.run();
  assert.equal(world.requests().length, 1);

  world.jobs.failing.add('start');
  assert.equal((await send(world.env, '/settings/alerts', { form, cookie: await cookie() })).status, 500);
  world.jobs.failing.clear();
  assert.equal((await send(world.env, '/settings/alerts', { form: { ...form, function: 'codeql' }, cookie: await cookie() })).status, 303);
  assert.equal(world.jobs.commands.length, 2);
});

test('without the binding nothing is queued', async () => {
  delete world.env.LANGUAGE_JOB;
  const form = { function: 'language', installation: '1', repository: '10' };
  assert.equal((await send(world.env, '/settings/alerts', { form, cookie: await cookie() })).status, 303);
  assert.equal(world.jobs.storages.size, 0);
});

test('a removal deletes the queued checks and the records, and a job that cannot be reached fails it', async () => {
  await world.enable();
  await world.wake();
  await world.run();
  assert.ok(world.recordKeys().length > 0);
  assert.equal((await world.wake()).status, 202);

  world.jobs.failing.add('start');
  assert.equal((await removeData(world.objects, undefined, 1, [10], undefined, world.env.LANGUAGE_JOB)).outcome, 'failed');
  world.jobs.failing.clear();
  assert.equal((await removeData(world.objects, undefined, 1, [10], undefined, world.env.LANGUAGE_JOB)).outcome, 'deleted');
  assert.deepEqual(world.recordKeys(), []);
  assert.equal(world.storage.data.has('queue:10'), false);

  await world.enable();
  await world.wake();
  assert.equal((await removeData(world.objects, undefined, 1, 'all', undefined, world.env.LANGUAGE_JOB)).outcome, 'deleted');
  assert.equal(world.storage.data.size, 0);
  assert.equal(world.objects.storage(1).data.size, 0);
});

test('the records of the repositories in scope go with a removal, and the others stay', async () => {
  await world.enable();
  await world.enable(11);
  const store = world.objects.store();
  for (const id of [10, 11, 110]) await recordLanguage(1, store, id, [{ language: 'node', version: '24.5.0' }], 7);
  await finishRemoval(1, store, [10], [], [], []);
  // Repository 110 is not on, so nothing was recorded for it.
  assert.deepEqual(world.recordKeys(), ['language-request:11', 'language:11:node:24.5.0']);
});

test('the release object answers a GET with the stored data and any other call is the poke', async () => {
  const data: LanguageData = { language: 'node', readAt: '2026-12-22T00:00:00Z', releases: [], lines: [], advisories: [] };
  const storage = new Map<string, unknown>([['data:node', data]]);
  const object = new LanguageReleases({
    storage: {
      get: async <T>(key: string) => storage.get(key) as T | undefined,
      put: async (entries: Record<string, unknown>) => void Object.entries(entries).forEach(([key, value]) => storage.set(key, value)),
      delete: async () => 0,
      list: async () => new Map(),
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
  }, {}, []);
  assert.deepEqual(await (await object.fetch(new Request('https://releases.internal/data'))).json(), { languages: [] });
  const withSource = new LanguageReleases({
    storage: { get: async <T>(key: string) => storage.get(key) as T | undefined, put: async () => {}, delete: async () => 0, list: async () => new Map(), getAlarm: async () => null, setAlarm: async () => {} },
  }, {});
  assert.deepEqual(await (await withSource.fetch(new Request('https://releases.internal/data'))).json(), { languages: [data] });
});
