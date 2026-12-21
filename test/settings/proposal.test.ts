import assert from 'node:assert/strict';
import { beforeEach, mock, test, type Mock } from 'node:test';

import type { Env } from '../../src/index.ts';
import { environment, FakeGitHub, MemoryObjects, cookie, send } from './fake.ts';

let objects: MemoryObjects;
let env: Env;
let output: Mock<typeof console.log>;

beforeEach(() => {
  mock.restoreAll();
  output = mock.method(console, 'log', () => {});
  const github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [12, 'readonly', false]);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) => ({ installation: '1', repository: '10', ...over });
const turnOn = async (over: Record<string, string> = {}, as = {}) =>
  send(env, '/settings/proposal', { form: form(over), cookie: await cookie(as) });
const turnOff = (over: Record<string, string> = {}) => send(env, '/settings/proposal/delete', { form: form(over) });
const stored = () => objects.storage(1).data.get('repo:10') as { sections: { proposal?: { off?: true; setBy: unknown } } } | undefined;
const pageText = async () => (await send(env, '/settings?installation=1')).text();
const reasons = () => output.mock.calls.map((call) => (JSON.parse(call.arguments[0] as string) as { reason: string }).reason);

test('an admin turns the sync on, another takes it over, and it is turned off', async () => {
  const off = await pageText();
  assert.match(off, /Worker Proposal<\/span><span data-slot="badge"[^>]*>Confirm</);
  assert.ok(off.includes('Plus has no record of who added this repository'));
  assert.equal((await turnOn()).status, 303);
  assert.deepEqual(stored()?.sections.proposal?.setBy, { id: 5, login: 'alice' });
  const on = await pageText();
  assert.match(on, /Worker Proposal<\/span><span data-slot="badge"[^>]*>On</);
  assert.match(on, /Set by alice on 2\d{3}-\d\d-\d\d \d\d:\d\d UTC/);
  assert.match(on, /action="\/settings\/proposal\/delete"/);
  await turnOn({}, { userId: 6, login: 'bob' });
  assert.deepEqual(stored()?.sections.proposal?.setBy, { id: 6, login: 'bob' });
  assert.equal((await turnOff()).status, 303);
  assert.equal(stored()?.sections.proposal?.off, true);
  const after = await pageText();
  assert.match(after, /Worker Proposal<\/span><span data-slot="badge"[^>]*>Off</);
  assert.match(after, /Turned off by alice on 2\d{3}-\d\d-\d\d \d\d:\d\d UTC\./);
  assert.ok(!after.includes('action="/settings/proposal/delete"'));
  assert.deepEqual(reasons(), ['proposal-setting-saved', 'proposal-setting-saved', 'proposal-setting-deleted']);
});

test('only an admin of the repository, from this site and signed in, changes it', async () => {
  for (const change of [turnOn, turnOff]) {
    const answer = await change({ repository: '12' });
    assert.equal(answer.status, 403);
    assert.match(await answer.text(), /admin permission/);
  }
  assert.equal((await send(env, '/settings/proposal', { form: form(), origin: 'https://evil.example' })).status, 403);
  assert.equal((await send(env, '/settings/proposal', { form: form(), cookie: '' })).status, 403);
  assert.equal((await turnOn({ installation: 'x' })).status, 400);
  assert.equal(objects.sent.length, 0);
  assert.ok(reasons().includes('proposal-setting-refused'));
});

test('a failing object is reported, and a missing binding answers 503', async () => {
  objects.failing.add('1 put-section');
  assert.equal((await turnOn()).status, 500);
  objects.failing = new Set(['1 turn-off']);
  assert.equal((await turnOff()).status, 500);
  env = { ...env, INSTALLATIONS: undefined };
  assert.equal((await turnOn()).status, 503);
  assert.equal((await turnOff()).status, 503);
});
