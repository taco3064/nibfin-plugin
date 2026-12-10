import assert from 'node:assert/strict';
import { beforeEach, mock, test, type Mock } from 'node:test';

import type { Env } from '../../src/index.ts';
import { putSection } from '../../src/settings/store.ts';
import { environment, FakeGitHub, MemoryObjects, send } from './fake.ts';

let github: FakeGitHub;
let objects: MemoryObjects;
let env: Env;
let output: Mock<typeof console.log>;

beforeEach(() => {
  mock.restoreAll();
  output = mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [12, 'readonly', false]);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) =>
  ({ installation: '1', repository: '10', workflow: '.github/workflows/ci.yml', mode: 'write', format: '2', ...over });
const save = (over: Record<string, string> = {}) => send(env, '/settings/filing', { form: form(over) });
const remove = (over: Record<string, string> = {}) => send(env, '/settings/filing/delete', { form: form(over) });
const stored = () => objects.storage(1).data.get('repo:10') as { sections: { filing?: Record<string, unknown> } } | undefined;
const pageText = async () => (await send(env, '/settings?installation=1')).text();
const reasons = () => output.mock.calls.map((call) => (JSON.parse(call.arguments[0] as string) as { reason: string }).reason);

test('an admin saves the workflow, mode and list version, sees them, and deletes them', async () => {
  assert.equal((await save()).status, 303);
  const setting = stored()?.sections.filing;
  assert.deepEqual({ ...setting, setAt: null }, {
    workflow: '.github/workflows/ci.yml',
    mode: 'write',
    format: 2,
    setBy: { id: 5, login: 'alice' },
    setAt: null,
  });
  const shown = await pageText();
  assert.match(shown, /Workflow: \.github\/workflows\/ci\.yml<\/li><li>Mode: write<\/li><li>List version: 2/);
  assert.match(shown, /Set by alice at 2/);
  assert.match(shown, /action="\/settings\/filing\/delete"/);
  assert.equal((await remove()).status, 303);
  assert.equal(stored(), undefined);
  assert.deepEqual(reasons(), ['filing-setting-saved', 'filing-setting-deleted']);
});

test('the form offers version 2 first and links to the format', async () => {
  const text = await pageText();
  assert.match(text, /<select name="format"><option value="2">version 2<\/option><option value="1">version 1 \(deprecated/);
  assert.match(text, /#filing-a-workflows-failures/);
  assert.ok(!text.includes('action="/settings/filing/delete"'));
});

test('deleting a saved setting brings back what the Worker variables set', async () => {
  env = { ...env, FILING_REPOSITORY: 'acme/one', PLUS_FILING: 'write' };
  await save({ format: '1' });
  assert.ok(!(await pageText()).includes('(from Worker variables)'));
  await remove();
  assert.match(await pageText(), /e2e\.yml, mode write, list version 1 \(from Worker variables\)/);
  env = { ...env, PLUS_FILING: undefined };
  assert.match(await pageText(), /mode off/);
});

test('a setting without a setter is still shown', async () => {
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'filing', { workflow: 'w' });
  assert.match(await pageText(), /Mode: off.*\n<li>Set by unknown at unknown/);
});

test('a bad workflow path, mode or version stores nothing', async () => {
  const bad: Record<string, string>[] = [
    { workflow: 'ci.yml' },
    { workflow: '.github/workflows/a/b.yml' },
    { workflow: '.github/workflows/ci.json' },
    { mode: 'Write' },
    { format: '3' },
    { installation: 'x' },
  ];
  for (const over of bad) {
    assert.equal((await save(over)).status, 400, JSON.stringify(over));
  }
  const empty = await send(env, '/settings/filing', { form: { installation: '1', repository: '10' } });
  assert.equal(empty.status, 400);
  assert.equal(stored(), undefined);
});

test('only an admin of the repository, from this site and signed in, changes it', async () => {
  for (const change of [save, remove]) {
    const answer = await change({ repository: '12' });
    assert.equal(answer.status, 403);
    assert.match(await answer.text(), /admin permission/);
  }
  assert.equal((await send(env, '/settings/filing', { form: form(), origin: 'https://evil.example' })).status, 403);
  assert.equal((await send(env, '/settings/filing', { form: form(), cookie: '' })).status, 403);
  assert.equal(objects.sent.length, 0);
  assert.ok(reasons().includes('filing-setting-refused'));
});

test('a failing object is reported', async () => {
  objects.failing.add('1 put-section');
  assert.equal((await save()).status, 500);
  objects.failing = new Set(['1 delete-section']);
  assert.equal((await remove()).status, 500);
});

test('a page without the object binding answers 503', async () => {
  env = { ...env, INSTALLATIONS: undefined };
  assert.equal((await save()).status, 503);
  assert.equal((await remove()).status, 503);
});
