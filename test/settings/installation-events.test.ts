/* Installation events, from the signed webhook to the recorded owners and what removes them. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { repositorySettings } from '../../src/settings/index.ts';
import { finishRemoval, putNotionAuth, putNotionSection, setPause } from '../../src/settings/store.ts';
import { environment, MemoryObjects } from './fake.ts';

let objects: MemoryObjects;
let env: Env;
let output: Mock<typeof console.log>;

beforeEach(() => {
  mock.restoreAll();
  output = mock.method(console, 'log', () => {});
  mock.method(globalThis, 'fetch', () => Promise.reject(new Error('no GitHub call is expected')));
  objects = new MemoryObjects();
  env = environment(objects);
});

const alice = { id: 5, login: 'alice', type: 'User' };
const bob = { id: 6, login: 'bob', type: 'User' };
const reasons = () => output.mock.calls.map((call) => (JSON.parse(String(call.arguments[0])) as { reason: string }).reason);

async function deliver(event: string, payload: unknown): Promise<[number, string]> {
  const body = JSON.stringify(payload);
  const headers = {
    'X-GitHub-Event': event,
    'X-GitHub-Delivery': 'delivery-1',
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
  };
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body });
  const response = await worker.fetch(request, env, { waitUntil: () => {} });
  return [response.status, await response.text()];
}

const created = (sender: unknown = alice, id: unknown = 1) => ({ action: 'created', installation: { id }, sender });
const added = (ids: unknown[], sender: unknown = bob) =>
  ({ action: 'added', installation: { id: 1 }, repositories_added: ids.map((id) => ({ id })), sender });

const owners = async (...ids: number[]) => {
  const read = await repositorySettings(env, 1, ids.map((id) => ({ id, fullName: `Acme/${id}` })));
  return read.map(({ functions }) => functions.proposal.owner?.login ?? functions.proposal.state);
};

test('the installer owns every repository, and who added one owns that one', async () => {
  assert.deepEqual(await deliver('installation', created()), [200, 'recorded']);
  assert.deepEqual(await deliver('installation_repositories', added([11, 'x'])), [200, 'recorded']);
  assert.deepEqual(await owners(10, 11), ['alice', 'bob']);
  assert.deepEqual(objects.storage(1).data.get('owner:11'), { id: 6, login: 'bob' });
  assert.deepEqual(reasons(), ['installation-owner-recorded', 'language-check-skipped', 'installation-owner-recorded']);
});

test('more repositories than one storage call takes are recorded with one object call', async () => {
  const ids = Array.from({ length: 300 }, (_, at) => at + 1);
  await deliver('installation_repositories', added(ids));
  assert.equal(objects.sent.length, 1);
  assert.equal(objects.keys(1).length, 300);
});

test('a sender that is no user, and an event without a usable id, record nothing', async () => {
  const ignored: [string, unknown][] = [
    ['installation', created({ id: 9, login: 'app[bot]', type: 'Bot' })],
    ['installation', created(alice, 0)],
    ['installation', { ...created(), action: 'suspend' }],
    ['installation_repositories', added(['x'])],
    ['installation_repositories', { ...added([]), repositories_added: null }],
    ['installation_repositories', { ...added([10]), action: 'other' }],
    ['installation_target', created()],
    ['installation', null],
  ];
  for (const [event, payload] of ignored) assert.deepEqual(await deliver(event, payload), [200, 'ignored'], event);
  assert.equal(objects.sent.length, 0);
});

test('a record that cannot be written is answered with 500, to be redelivered', async () => {
  objects.failing.add('1 record-owner');
  assert.deepEqual(await deliver('installation', created()), [500, 'not recorded']);
  env = { ...env, INSTALLATIONS: undefined };
  assert.deepEqual(await deliver('installation', created()), [500, 'not configured']);
  assert.deepEqual(reasons(), ['installation-owner-record-failed', 'app-config-missing']);
});

async function records() {
  await deliver('installation', created());
  await deliver('installation_repositories', added([10, 11]));
  await setPause(1, objects.store(), 'proposal', 10, 6);
  await setPause(1, objects.store(), 'codeql', 11, 6);
}

test('removing a repository or the installation deletes the owner and pause records', async () => {
  await records();
  await finishRemoval(1, objects.store(), [10], []);
  assert.deepEqual(objects.keys(1), ['installer', 'owner:11', 'paused:codeql:11']);
  await finishRemoval(1, objects.store(), 'all', []);
  assert.deepEqual(objects.keys(1), []);
});

test('the records go also when an entry is kept for its Notion section', async () => {
  await records();
  const store = objects.store();
  const setBy = { id: 5, login: 'alice' };
  const setAt = '2026-12-10T00:00:00.000Z';
  await putNotionAuth(1, store, { accessToken: 'a', refreshToken: 'r', botId: 'bot', workspaceId: 'ws', workspaceName: 'Team', authorizedBy: setBy, authorizedAt: setAt });
  await putNotionSection(1, store, { id: 10, fullName: 'Acme/one' }, { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt });
  assert.deepEqual(await finishRemoval(1, store, 'all', []), { kept: 1 });
  assert.deepEqual(objects.keys(1), ['repo:10']);
});
