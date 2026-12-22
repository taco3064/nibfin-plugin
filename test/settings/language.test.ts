import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Env } from '../../src/index.ts';
import { repositorySettings } from '../../src/settings/index.ts';
import { finishRemoval } from '../../src/settings/store.ts';
import { cookie, environment, FakeGitHub, MemoryObjects, send } from './fake.ts';

let objects: MemoryObjects;
let env: Env;
let github: FakeGitHub;

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two'], [12, 'readonly', false]);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) => ({ function: 'language', installation: '1', repository: '10', ...over });
const turnOn = async (over: Record<string, string> = {}, as = {}) =>
  send(env, '/settings/alerts', { form: form(over), cookie: await cookie(as) });
const turnOff = (over: Record<string, string> = {}) => send(env, '/settings/alerts/delete', { form: form(over) });
const stored = () => objects.storage(1).data.get('repo:10') as { sections: { language?: { off?: true; setBy: unknown } } } | undefined;
const block = async () =>
  /Language security updates<\/span>.*?<\/details>/.exec(await (await send(env, '/settings?installation=1')).text())?.[0] ?? '';
const read = async () => (await repositorySettings(env, 1, [{ id: 10, fullName: 'Acme/one' }]))[0]?.functions.language;

test('without a record in an organization it waits, and a recorded owner makes it on', async () => {
  assert.match(await block(), /data-slot="badge"[^>]*>Confirm</);
  assert.equal((await read())?.state, 'confirm');
  objects.storage(1).data.set('owner:10', { id: 7, login: 'carol' });
  assert.match(await block(), /data-slot="badge"[^>]*>On</);
  assert.deepEqual(await read(), { state: 'on', owner: { id: 7, login: 'carol' }, choice: null, paused: false });
});

test('the page says what the function covers and who gets the requests', async () => {
  const text = await block();
  assert.ok(text.includes('Node.js, PHP, .NET, Go, Python or Java'));
  assert.ok(text.includes('Language security updates: owner action'));
  assert.ok(text.includes('name="function" value="language"'));
});

test('an admin turns it on, turns it off, and another takes it over', async () => {
  assert.equal((await turnOn()).status, 303);
  assert.deepEqual(stored()?.sections.language?.setBy, { id: 5, login: 'alice' });
  assert.match(await block(), /Set by alice on/);
  assert.equal((await turnOff()).status, 303);
  assert.equal(stored()?.sections.language?.off, true);
  assert.match(await block(), /data-slot="badge"[^>]*>Off</);
  assert.equal((await read())?.state, 'off');
  await turnOn({}, { userId: 6, login: 'bob' });
  assert.deepEqual((await read())?.owner, { id: 6, login: 'bob' });
});

test('only an admin of the repository, from this site, changes it', async () => {
  for (const change of [turnOn, turnOff]) {
    assert.equal((await change({ repository: '12' })).status, 403);
    assert.equal((await change({ function: 'proposal' })).status, 400);
  }
  assert.equal((await send(env, '/settings/alerts', { form: form(), origin: 'https://evil.example' })).status, 403);
  assert.equal(objects.sent.length, 0);
});

test('a pause of the current owner shows Paused, and a take-over clears it', async () => {
  await turnOn();
  objects.storage(1).data.set('paused:language:10', 5);
  assert.match(await block(), />Paused<\/span>/);
  assert.equal((await read())?.paused, true);
  await turnOn({}, { userId: 6, login: 'bob' });
  assert.ok(!objects.keys(1).includes('paused:language:10'));
  assert.match(await block(), /data-slot="badge"[^>]*>On</);
});

test('a removal deletes the choice and the pause', async () => {
  await turnOn();
  objects.storage(1).data.set('paused:language:10', 5);
  await finishRemoval(1, objects.store(), 'all', []);
  assert.ok(!objects.keys(1).some((key) => key === 'repo:10' || key.startsWith('paused:language')));
});
