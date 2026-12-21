/* The stored Sentry connections: their tokens, and what removing the App takes with it. */
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { removeData } from '../../src/settings/removal.ts';
import {
  finishRemoval,
  listSentryAuths,
  planRemoval,
  putSection,
  removeSentryAuth,
  sentryTarget,
  sentryToken,
} from '../../src/settings/store.ts';
import { dropSentryIndex, getSentryIndex } from '../../src/sentry/installation.ts';
import { Budget } from '../../src/settings/budget.ts';
import { MemoryIndex, MemoryObjects } from './fake.ts';
import { APP, connect, grant, later, OTHER_UUID, UUID } from './sentry-testing.ts';

let objects: MemoryObjects;
let index: MemoryIndex;
let answer: () => Response | Promise<Response>;
let requests: number;

beforeEach(() => {
  mock.restoreAll();
  objects = new MemoryObjects();
  objects.env = APP;
  index = new MemoryIndex();
  requests = 0;
  answer = grant('second-token');
  mock.method(globalThis, 'fetch', async () => {
    requests += 1;
    return answer();
  });
});

const token = (rejected: string | null = null) => sentryToken(1, objects.store(), UUID, null, rejected);
const held = () => (objects.storage(1).data.get(`sentry-auth:${UUID}`) as { token: string } | undefined)?.token;
const ok = (value: string) => ({ state: 'ok', token: value, organization: 'acme' });

test('a token with five minutes left is handed out, one with less is renewed', async () => {
  await connect(objects, index, { expiresAt: later(6 * 60_000) });
  assert.deepEqual(await token(), ok('sentry-token'));
  assert.equal(requests, 0);
  await connect(objects, index, { expiresAt: later(4 * 60_000) });
  assert.deepEqual(await token(), ok('second-token'));
  assert.equal(held(), 'second-token');
});

test('simultaneous requests share one renewal', async () => {
  await connect(objects, index, { expiresAt: later(0) });
  answer = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return grant('second-token')();
  };
  const all = await Promise.all([token(), token(), token('sentry-token')]);
  assert.deepEqual(all, [ok('second-token'), ok('second-token'), ok('second-token')]);
  assert.equal(requests, 1);
});

test('a connection removed during a renewal gets no token back', async () => {
  await connect(objects, index, { expiresAt: later(0) });
  answer = () => {
    objects.storage(1).data.delete(`sentry-auth:${UUID}`);
    return grant('second-token')();
  };
  assert.deepEqual(await token(), { state: 'gone' });
  assert.equal(held(), undefined);
});

test('a token replaced during a renewal is kept', async () => {
  await connect(objects, index, { expiresAt: later(0) });
  answer = async () => {
    await connect(objects, index, { token: 'reconnected' });
    return grant('second-token')();
  };
  assert.deepEqual(await token(), ok('reconnected'));
});

test('a failed renewal keeps a token that still works, never a refused or expired one', async () => {
  answer = () => Response.json({}, { status: 409 });
  await connect(objects, index, { expiresAt: later(60_000) });
  assert.deepEqual(await token(), ok('sentry-token'));
  assert.deepEqual(await token('sentry-token'), { state: 'failed' });
  await connect(objects, index, { expiresAt: later(-1) });
  assert.deepEqual(await token(), { state: 'failed' });
  objects = new MemoryObjects();
  await connect(objects, index, { expiresAt: later(-1) });
  requests = 0;
  assert.deepEqual(await token(), { state: 'failed' });
  assert.equal(requests, 0);
});

const verification = { sentryInstallation: UUID, projectId: '42' };

test('connections are listed without tokens and found by project', async () => {
  await connect(objects, index);
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', verification);
  await putSection(1, objects.store(), { id: 11, fullName: 'Acme/two' }, 'sentry', { clientSecret: 's' });
  assert.deepEqual(await listSentryAuths(1, objects.store()), [
    { sentryInstallation: UUID, organization: 'acme', connectedBy: { id: 5, login: 'alice' } },
  ]);
  assert.equal((await sentryTarget(1, objects.store(), UUID, '42'))?.repositoryId, 10);
  assert.equal(await sentryTarget(1, objects.store(), UUID, '43'), null);
  assert.equal(await sentryTarget(1, objects.store(), OTHER_UUID, '42'), null);
  assert.equal(await removeSentryAuth(1, objects.store(), OTHER_UUID), false);
  assert.equal(await removeSentryAuth(1, objects.store(), UUID, 6), false);
  assert.equal(await removeSentryAuth(1, objects.store(), UUID), true);
  assert.deepEqual(objects.keys(1), ['repo:11']);
});

test('an index entry is deleted only by the installation it names', async () => {
  await connect(objects, index);
  const entries = { objects: index, budget: new Budget(0, 3) };
  await dropSentryIndex(entries, UUID, 2);
  assert.equal(await getSentryIndex(entries, UUID), 1);
  index.failing.add('get');
  await assert.rejects(getSentryIndex(entries, UUID), /object failed/);
  await assert.rejects(getSentryIndex(entries, UUID), /budget/);
});

test('removing the App deletes the index entries and the connections', async () => {
  await connect(objects, index);
  await connect(objects, index, { sentryInstallation: OTHER_UUID });
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', verification);
  assert.deepEqual((await planRemoval(1, objects.store(), [10])).sentry, []);
  assert.deepEqual(await removeData(objects, undefined, 1, 'all', index), { outcome: 'deleted', kept: 0 });
  assert.deepEqual(objects.keys(1), []);
  assert.equal(index.entry(UUID), undefined);
  assert.equal(index.entry(OTHER_UUID), undefined);
});

test('removing one repository deletes its section only', async () => {
  await connect(objects, index);
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', verification);
  assert.deepEqual(await removeData(objects, undefined, 1, [10], index), { outcome: 'deleted', kept: 0 });
  assert.deepEqual(objects.keys(1), [`sentry-auth:${UUID}`]);
  assert.equal(index.entry(UUID), 1);
});

test('an index entry that cannot be dropped leaves a marker a redelivery continues from', async () => {
  await connect(objects, index);
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', verification);
  index.failing.add('drop');
  assert.deepEqual(await removeData(objects, undefined, 1, 'all', index), { outcome: 'failed', kept: 0 });
  assert.deepEqual(objects.keys(1), [`sentry-left:${UUID}`]);
  assert.deepEqual(await removeData(objects, undefined, 1, 'all'), { outcome: 'failed', kept: 0 });
  index.failing.clear();
  assert.deepEqual(await removeData(objects, undefined, 1, 'all', index), { outcome: 'deleted', kept: 0 });
  assert.deepEqual(objects.keys(1), []);
  assert.equal(index.entry(UUID), undefined);
});

test('a marker stays beside what else is still kept', async () => {
  await connect(objects, index);
  await connect(objects, index, { sentryInstallation: OTHER_UUID });
  assert.deepEqual(await finishRemoval(1, objects.store(), 'all', [], [], [UUID]), { kept: 1 });
  assert.deepEqual(objects.keys(1), [`sentry-left:${OTHER_UUID}`]);
});

test('index entries beyond the cap of one delivery wait for the next', async () => {
  for (let i = 0; i < 41; i += 1) {
    await connect(objects, index, { sentryInstallation: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}` });
  }
  assert.deepEqual(await removeData(objects, undefined, 1, 'all', index), { outcome: 'partial', kept: 0 });
  assert.equal(objects.keys(1).length, 1);
  assert.deepEqual(await removeData(objects, undefined, 1, 'all', index), { outcome: 'deleted', kept: 0 });
  assert.deepEqual(objects.keys(1), []);
});

test('removing a connection keeps the other sections of its repositories', async () => {
  await connect(objects, index);
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', verification);
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'filing', { mode: 'log' });
  assert.equal(await removeSentryAuth(1, objects.store(), UUID), true);
  assert.deepEqual(objects.storage(1).data.get('repo:10'), { fullName: 'Acme/one', sections: { filing: { mode: 'log' } } });
});
