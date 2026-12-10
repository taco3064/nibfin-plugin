import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';

import worker from '../../src/index.ts';
import { getRepositories, putSection } from '../../src/settings/store.ts';
import { OTHER_PAGE, World, WS } from './fake.ts';

let world: World;
beforeEach(async () => {
  world = new World();
  await world.connect(1);
  await world.map(1, 10, 'Acme/one');
  await world.map(1, 11, 'Acme/two', { pageId: OTHER_PAGE });
});

async function webhook(event: string, payload: unknown): Promise<number> {
  const body = JSON.stringify(payload);
  const headers = {
    'X-GitHub-Event': event,
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
  };
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body });
  return (await worker.fetch(request, world.env, { waitUntil: () => {} })).status;
}

const uninstall = () => webhook('installation', { action: 'deleted', installation: { id: 1 } });
const removeRepository = (id: number) => webhook('installation_repositories', {
  action: 'removed',
  installation: { id: 1 },
  repositories_removed: [{ id }],
});

test('uninstalling deletes the connections, mappings and entries, without calling Notion', async () => {
  assert.equal(await uninstall(), 200);
  assert.deepEqual([world.objects.keys(1), world.entries()], [[], []]);
  assert.equal(world.calls.length, 0);
});

test('removing a repository deletes its mapping and entry, and keeps the connection', async () => {
  assert.equal(await removeRepository(10), 200);
  assert.deepEqual(world.objects.keys(1), [`notion-auth:${WS}:bot-1:5`, 'repo:11']);
  assert.equal(world.entries().length, 1);
});

test('an entry that could not be dropped is dropped by a redelivery', async () => {
  for (const remove of [uninstall, () => removeRepository(10)]) {
    world.workspaces.failing.add('drop');
    assert.equal(await remove(), 500);
    assert.ok(world.objects.keys(1).includes('repo:10'));
    assert.ok(world.entries().length > 0);
    world.workspaces.failing.clear();
    assert.equal(await remove(), 200);
    assert.ok(!world.objects.keys(1).includes('repo:10'));
    await world.connect(1);
    await world.map(1, 10, 'Acme/one');
    await world.map(1, 11, 'Acme/two', { pageId: OTHER_PAGE });
  }
  // The connections of a removed installation go even while an entry is left.
  world.workspaces.failing.add('drop');
  assert.equal(await uninstall(), 500);
  assert.deepEqual(world.objects.keys(1), ['repo:10', 'repo:11']);
  delete world.env.NOTION_WORKSPACES;
  assert.equal(await uninstall(), 500);
});

test('a repository kept for a redelivery loses its other settings, Sentry credentials included', async () => {
  await putSection(1, world.objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', { clientSecret: 'secret' });
  world.workspaces.failing.add('drop');
  assert.equal(await removeRepository(10), 500);
  const { repositories } = await getRepositories(1, world.objects.store(), [10]);
  assert.deepEqual(Object.keys(repositories[10]?.sections ?? {}), ['notion']);
});

test('more workspaces than one delivery covers take a second one', async () => {
  for (let id = 100; id < 140; id += 1) {
    await world.connect(1, { workspaceId: `w-${id}` });
    await world.map(1, id, `Acme/r${id}`, { workspaceId: `w-${id}` });
  }
  assert.equal(await uninstall(), 500);
  assert.match(world.lines(), /installation-data-delete-partial/);
  assert.equal(world.workspaces.commands.length, 40);
  assert.equal(await uninstall(), 200);
  assert.deepEqual(world.objects.keys(1), []);
});
