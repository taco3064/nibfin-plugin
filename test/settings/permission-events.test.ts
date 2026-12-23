/* The installation event that says new permissions were accepted, and the starts of the installation events. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, mock, test } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { accepted } from '../../src/routes/permission-events.ts';
import { environment, MemoryObjects } from './fake.ts';

let objects: MemoryObjects;
let env: Env;

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  objects = new MemoryObjects();
  env = environment(objects);
});

async function deliver(event: string, payload: unknown, over: Partial<Env> = {}): Promise<[number, string]> {
  const body = JSON.stringify(payload);
  const headers = {
    'X-GitHub-Event': event,
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
  };
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body });
  const response = await worker.fetch(request, { ...env, ...over }, { waitUntil: () => {} });
  return [response.status, await response.text()];
}

const accept = (over: Record<string, unknown> = {}) => ({
  action: 'new_permissions_accepted',
  installation: { id: 1 },
  repositories: [{ id: 10, full_name: 'Acme/one' }, { id: 11 }],
  ...over,
});
const scans = () => objects.keys(1).filter((key) => key.startsWith('alert-scan:'));

test('accepted permissions start the reads of the repositories the event names', async () => {
  objects.storage(1).data.set('alert-scan:codeql:12', { state: 'pending', stamp: 'a', triedAt: new Date().toISOString() });
  assert.deepEqual(await deliver('installation', accept()), [200, 'recorded']);
  assert.deepEqual(scans(), ['alert-scan:codeql:10', 'alert-scan:dependabot:10']);
  assert.deepEqual(objects.sent.map(({ command }) => command), ['permissions-accepted']);
  assert.deepEqual(await deliver('installation', accept({ repositories: undefined })), [200, 'recorded']);
});

test('other events, actions and installations are not the acceptance of permissions', () => {
  assert.equal(accepted('installation_repositories', accept()), null);
  assert.equal(accepted('installation', accept({ action: 'created' })), null);
  assert.equal(accepted('installation', accept({ installation: { id: 0 } })), null);
  assert.equal(accepted('installation', accept({ installation: {} })), null);
  assert.equal(accepted('installation', null), null);
  assert.deepEqual(accepted('installation', accept()), { installation: 1, repositories: [{ id: 10, fullName: 'Acme/one' }] });
});

test('a write that fails or a missing binding is answered with 500, to be redelivered', async () => {
  objects.failing.add('1 permissions-accepted');
  assert.deepEqual(await deliver('installation', accept()), [500, 'not queued']);
  assert.deepEqual(await deliver('installation', accept(), { INSTALLATIONS: undefined }), [500, 'not configured']);
});

test('installing and adding repositories start their reads, and a failed start is answered with 500', async () => {
  const sender = { id: 5, login: 'alice', type: 'User' };
  const added = { action: 'added', installation: { id: 1 }, repositories_added: [{ id: 10, full_name: 'Acme/one' }], sender };
  assert.deepEqual(await deliver('installation_repositories', added), [200, 'recorded']);
  assert.deepEqual(scans(), ['alert-scan:codeql:10', 'alert-scan:dependabot:10']);
  assert.ok(objects.sent.some(({ command }) => command === 'start-alert-scans'));
  objects.failing.add('1 start-alert-scans');
  assert.deepEqual(await deliver('installation', { action: 'created', installation: { id: 1 }, repositories: added.repositories_added, sender }), [500, 'not queued']);
});
