import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { linkKey, mappingKey, putLink, putMapping, putSection, type Mapping } from '../../src/settings/store.ts';
import { environment, mapping, MemoryObjects } from './fake.ts';

let objects: MemoryObjects;
let output: Mock<typeof console.log>;

beforeEach(() => {
  mock.restoreAll();
  objects = new MemoryObjects();
  output = mock.method(console, 'log', () => {});
});

async function webhook(event: string, payload: unknown, env: Env = environment(objects)): Promise<[number, string]> {
  const body = JSON.stringify(payload);
  const headers = {
    'X-GitHub-Event': event,
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
  };
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body });
  const response = await worker.fetch(request, env, { waitUntil: () => {} });
  return [response.status, await response.text()];
}

const uninstall = (id: number) => webhook('installation', { action: 'deleted', installation: { id } });
const remove = (id: number, ...repositories: number[]) => webhook('installation_repositories', {
  action: 'removed',
  installation: { id },
  repositories_removed: repositories.map((repository) => ({ id: repository })),
});

/** Stores a mapping as a save does: the link first when it crosses installations. */
async function save(value: Mapping) {
  const { source, target } = value;
  if (source.installationId !== target.installationId) {
    await putLink(target.installationId, objects.store(), {
      targetRepositoryId: target.repositoryId,
      function: value.function,
      sourceInstallationId: source.installationId,
      sourceRepositoryId: source.repositoryId,
    });
  }
  await putMapping(source.installationId, objects.store(), value);
}

const section = (installation: number, id: number) =>
  putSection(installation, objects.store(), { id, fullName: `x/${id}` }, 'retest', true);

const linkTo = (target: number, source = 1) =>
  linkKey({ targetRepositoryId: target, function: 'retest', sourceInstallationId: source, sourceRepositoryId: 10 });

test('uninstalling empties that installation and leaves an unrelated one alone', async () => {
  await section(1, 10);
  await save(mapping([1, 10, 'a/one'], [1, 11, 'a/two']));
  await section(9, 90);
  assert.deepEqual(await uninstall(1), [200, 'deleted']);
  assert.deepEqual(objects.keys(1), []);
  assert.deepEqual(objects.keys(9), ['repo:90']);
  assert.deepEqual([...new Set(objects.sent.slice(-2).map((sent) => sent.id))], [1]);
  assert.match(String(output.mock.calls.at(-1)?.arguments[0]), /installation-data-deleted/);
});

test('uninstalling the target deletes the mapping to it and keeps the source\'s data', async () => {
  await section(1, 10);
  await save(mapping([1, 10, 'a/one'], [2, 20, 'b/one']));
  assert.deepEqual(await uninstall(2), [200, 'deleted']);
  assert.deepEqual(objects.keys(1), ['repo:10']);
  assert.deepEqual(objects.keys(2), []);
});

test('uninstalling the source deletes the link its mapping left in the target', async () => {
  await section(1, 10);
  await save(mapping([2, 20, 'b/one'], [1, 10, 'a/one']));
  assert.deepEqual(await uninstall(2), [200, 'deleted']);
  assert.deepEqual(objects.keys(1), ['repo:10']);
});

test('removing a repository deletes its settings and every mapping naming it', async () => {
  await section(1, 10);
  await section(1, 11);
  // Local mappings from and to the removed repository, and one that crosses from it.
  await save(mapping([1, 10, 'a/one'], [1, 11, 'a/two']));
  await save(mapping([1, 11, 'a/two'], [1, 10, 'a/one'], 'sentry'));
  await save(mapping([1, 10, 'a/one'], [2, 21, 'b/two'], 'language'));
  // A mapping stored elsewhere whose target is the removed repository.
  await save(mapping([3, 30, 'c/one'], [1, 10, 'a/one']));
  await save(mapping([1, 11, 'a/two'], [1, 11, 'a/two'], 'filing'));

  assert.deepEqual(await remove(1, 10), [200, 'deleted']);
  assert.deepEqual(objects.keys(1), [mappingKey('filing', 11), 'repo:11']);
  assert.deepEqual(objects.keys(2), []);
  assert.deepEqual(objects.keys(3), []);
});

test('a removal delivered again ends in the same state', async () => {
  await save(mapping([1, 10, 'a/one'], [2, 20, 'b/one']));
  assert.deepEqual(await remove(2, 20), [200, 'deleted']);
  assert.deepEqual(await remove(2, 20), [200, 'deleted']);
  assert.deepEqual([objects.keys(1), objects.keys(2)], [[], []]);
});

test('a link left without its mapping goes with the removal', async () => {
  await putLink(2, objects.store(), { targetRepositoryId: 20, function: 'retest', sourceInstallationId: 1, sourceRepositoryId: 10 });
  assert.deepEqual(await remove(2, 20), [200, 'deleted']);
  assert.deepEqual([objects.keys(1), objects.keys(2)], [[], []]);
});

test('a stale link of a re-targeted mapping never deletes it', async () => {
  for (const removal of [() => remove(2, 20), () => uninstall(2)]) {
    objects = new MemoryObjects();
    await save(mapping([1, 10, 'a/one'], [2, 20, 'b/one']));
    // The save to the new target stopped before it dropped the old link.
    await save(mapping([1, 10, 'a/one'], [3, 30, 'c/one']));
    assert.deepEqual(objects.keys(2), [linkTo(20)]);

    assert.deepEqual(await removal(), [200, 'deleted']);
    assert.deepEqual(objects.keys(1), [mappingKey('retest', 10)]);
    assert.deepEqual(objects.keys(2), []);
    assert.deepEqual(objects.keys(3), [linkTo(30)]);
    assert.match(String(output.mock.calls.at(-1)?.arguments[0]), /"kept":1/);
  }
});

test('a removal of the old target racing a re-target keeps the new mapping and its link', async () => {
  const next = mapping([1, 10, 'a/one'], [3, 30, 'c/one']);
  const link = () => putLink(3, objects.store(), {
    targetRepositoryId: 30,
    function: 'retest',
    sourceInstallationId: 1,
    sourceRepositoryId: 10,
  });
  // The removal runs between the save's link and its mapping, and between the mapping and the old link's drop.
  for (const steps of [[link, 'removal', () => putMapping(1, objects.store(), next)], [link, () => putMapping(1, objects.store(), next), 'removal']] as const) {
    objects = new MemoryObjects();
    await save(mapping([1, 10, 'a/one'], [2, 20, 'b/one']));
    for (const step of steps) {
      if (step === 'removal') await remove(2, 20);
      else await step();
    }
    assert.deepEqual(objects.keys(1), [mappingKey('retest', 10)]);
    assert.deepEqual(objects.keys(2), []);
    assert.deepEqual(objects.keys(3), [linkTo(30)]);
  }
});

test('a failed object call answers 500, and a redelivery finishes the rest', async () => {
  await save(mapping([1, 10, 'a/one'], [2, 20, 'b/one']));
  await save(mapping([1, 11, 'a/two'], [3, 30, 'c/one']));
  await section(1, 10);
  objects.failing.add('2 drop');
  assert.deepEqual(await uninstall(1), [500, 'not deleted']);
  assert.match(String(output.mock.calls.at(-1)?.arguments[0]), /installation-data-delete-failed/);
  assert.deepEqual(objects.keys(1), [mappingKey('retest', 10)]);
  assert.deepEqual(objects.keys(3), []);

  objects.failing.clear();
  assert.deepEqual(await uninstall(1), [200, 'deleted']);
  assert.deepEqual([objects.keys(1), objects.keys(2)], [[], []]);

  objects.failing.add('1 plan-removal');
  assert.deepEqual(await uninstall(1), [500, 'not deleted']);
});

test('more than 40 other installations take a second delivery', async () => {
  for (let at = 1; at <= 41; at += 1) await save(mapping([1, 100 + at, 'a/s'], [100 + at, 20, 'b/t']));
  const sent = objects.sent.length;
  assert.deepEqual(await uninstall(1), [500, 'not deleted']);
  assert.equal(objects.sent.length - sent, 42);
  assert.match(String(output.mock.calls.at(-1)?.arguments[0]), /installation-data-delete-partial/);
  assert.equal(objects.keys(1).length, 1);
  assert.deepEqual(await uninstall(1), [200, 'deleted']);
  assert.deepEqual(objects.keys(1), []);
});

test('other actions and unusable payloads of these events are ignored', async () => {
  const ignored: [string, unknown][] = [
    ['installation', { action: 'created', installation: { id: 1 } }],
    ['installation', { action: 'deleted' }],
    ['installation_repositories', { action: 'added', installation: { id: 1 } }],
    ['installation_repositories', { action: 'removed', installation: { id: 1 } }],
    ['installation_repositories', { action: 'removed', installation: { id: 1 }, repositories_removed: [null] }],
  ];
  for (const [event, payload] of ignored) assert.deepEqual(await webhook(event, payload), [200, 'ignored']);
  assert.equal(objects.sent.length, 0);
});

test('without the binding a removal fails', async () => {
  const env = environment(objects, { INSTALLATIONS: undefined });
  const [status] = await webhook('installation', { action: 'deleted', installation: { id: 1 } }, env);
  assert.equal(status, 500);
});
