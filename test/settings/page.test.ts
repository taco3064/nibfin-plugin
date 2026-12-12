import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { installationTokenFor } from '../../src/github/app.ts';
import type { Env } from '../../src/index.ts';
import { mappingActive } from '../../src/settings/mapping.ts';
import { linkKey, mappingKey, putSection } from '../../src/settings/store.ts';
import { APP_TOKEN, environment, FakeGitHub, mapping, MemoryObjects, privateKey, send, USER_TOKEN } from './fake.ts';

let github: FakeGitHub;
let objects: MemoryObjects;
let env: Env;

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two'], [12, 'readonly', false]);
  github.add(2, 'beta', [20, 'one'], [21, 'other', false]);
  github.add(3, 'gamma', [30, 'one']);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) =>
  ({ function: 'retest', installation: '1', source: '10', target: 'beta/one', ...over });
const save = (over: Record<string, string> = {}) => send(env, '/settings/mapping', { form: form(over) });
const remove = (over: Record<string, string> = {}) => send(env, '/settings/mapping/delete', { form: form(over) });
const link = (target: number) =>
  linkKey({ targetRepositoryId: target, function: 'retest', sourceInstallationId: 1, sourceRepositoryId: 10 });
const nothingStored = () => assert.ok([...objects.storages.values()].every((storage) => storage.data.size === 0));
const status = (code: number) => () => new Response('{}', { status: code });

test('the page lists the installations the user reaches, with security headers', async () => {
  const answer = await send(env, '/settings');
  assert.equal(answer.status, 200);
  assert.equal(
    answer.headers.get('Content-Security-Policy'),
    'default-src \'none\'; form-action \'self\'; style-src \'unsafe-inline\'; font-src \'self\'',
  );
  assert.equal(answer.headers.get('X-Frame-Options'), 'DENY');
  const text = await answer.text();
  for (const id of [1, 2, 3]) assert.ok(text.includes(`href="/settings?installation=${id}"`));
  assert.equal(objects.sent.length, 0);
  assert.ok(github.calls.every((call) => call.auth === `Bearer ${USER_TOKEN}`));
});

test('an installation page reads its admin repositories with one object call', async () => {
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'filing', { mode: '<b>' });
  await putSection(1, objects.store(), { id: 12, fullName: 'Acme/readonly' }, 'retest', 'hidden-value');
  await save();
  env.SENTRY_TARGET = 'acme/two';
  env.SENTRY_PROJECT_SLUG = 'site';
  objects.sent = [];
  const answer = await send(env, '/settings?installation=1');
  const text = await answer.text();
  assert.equal(answer.status, 200);
  assert.deepEqual(objects.sent, [{ id: 1, command: 'get-repositories' }, { id: 1, command: 'list-notion-auths' }]);
  assert.match(text, /Mode: &lt;b&gt;<\/li>/);
  assert.match(text, /site.*\(from Worker variables\)/);
  assert.match(text, /Verification notice \/ retest: beta\/one, set by alice/);
  assert.match(text, /Not set/);
  assert.match(text, /Without admin permission<\/h3><ul><li>Acme\/readonly<\/li>/);
  assert.ok(!text.includes('hidden-value'));
});

test('each admin repository shows where its notice goes, with a form to map it', async () => {
  await save();
  env.RETEST_SOURCES = 'acme/one, acme/two';
  env.RETEST_TARGET = 'beta/<listed>';
  const text = await (await send(env, '/settings?installation=1')).text();
  const [one = '', two = ''] = text.split('<section>').slice(1);
  assert.match(one, /beta\/one, set by alice/);
  assert.ok(!one.includes('listed') && !one.includes('<h4>Mappings</h4>'));
  assert.match(two, /beta\/&lt;listed&gt; \(from Worker variables\)/);
  for (const [block, id] of [[one, 10], [two, 11]] as const) {
    assert.ok(block.includes('name="function" value="retest"'));
    assert.ok(block.includes(`name="source" value="${id}"`));
  }
  assert.ok(!text.includes('<option value="retest">'));
  // Every function has a block of its own, so there is no general mapping form.
  assert.ok(!text.includes('Save a mapping') && !text.includes('<select name="function">'));

  env.RETEST_SOURCES = undefined;
  const unset = await (await send(env, '/settings?installation=1')).text();
  assert.match(unset, /retest<\/h4><p>Not set\./);
});

test('mappings of the other functions are listed apart from retest', async () => {
  await save({ function: 'sentry' });
  const text = await (await send(env, '/settings?installation=1')).text();
  assert.match(text, /<h4>Mappings<\/h4><ul><li>Error filing \/ Sentry: beta\/one/);
});

test('a user without admin sees names only, and nothing is read', async () => {
  github.add(4, 'delta', [40, 'one', false]);
  const text = await (await send(env, '/settings?installation=4')).text();
  assert.match(text, /delta\/one/);
  assert.ok(!text.includes('<section>'));
  assert.equal(objects.sent.length, 0);
});

test('an installation the user does not reach is not found', async () => {
  for (const id of ['99', 'x']) assert.equal((await send(env, `/settings?installation=${id}`)).status, 404);
  assert.equal(objects.sent.length, 0);
});

test('lists cut short by the budget never grant access', async () => {
  github.installations = [];
  for (let id = 1; id <= 1000; id += 1) github.add(id, `account${id}`, [id, 'one']);
  const list = await (await send(env, '/settings')).text();
  assert.match(list, /cut short/);
  assert.equal(github.calls.length, 10);

  github.calls = [];
  const missing = await send(env, '/settings?installation=1001');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /cut short/);

  // The save has eight calls for its lists: the target account lies beyond them.
  github.calls = [];
  const refused = await save({ target: 'account900/one' });
  assert.equal(refused.status, 403);
  assert.equal(github.calls.length, 8);
  nothingStored();

  github.installations = [];
  github.add(1, 'big', ...Array.from({ length: 1100 }, (_, at): [number, string] => [at + 1, `r${at}`]));
  github.calls = [];
  const page = await (await send(env, '/settings?installation=1')).text();
  assert.match(page, /cut short/);
  assert.ok(page.includes('big/r0') && !page.includes('big/r1099'));
  assert.equal(github.calls.length, 10);
  assert.equal(objects.sent.length, 2);
});

test('a failing GitHub or object is reported, and an ended token signs out', async () => {
  for (const path of ['/settings', '/settings?installation=1']) {
    github.answers.set('GET /user/installations', status(500));
    assert.equal((await send(env, path)).status, 502);
    github.answers.set('GET /user/installations', status(401));
    assert.match(await (await send(env, path)).text(), /href="\/login"/);
    github.answers.clear();
  }
  github.answers.set('GET /user/installations/1/repositories', () => Response.json({}));
  assert.equal((await send(env, '/settings?installation=1')).status, 502);
  github.answers.clear();
  github.answers.set('GET /user/installations', () => Response.json({ installations: [{ id: 1 }] }));
  assert.equal((await send(env, '/settings?installation=1')).status, 200);
  github.answers.clear();
  objects.failing.add('1 get-repositories');
  assert.equal((await send(env, '/settings?installation=1')).status, 500);
});

test('a saved mapping names who set it, with its link in the target installation', async () => {
  const answer = await save();
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get('Location'), '/settings?installation=1');
  const stored = objects.storage(1).data.get(mappingKey('retest', 10)) as ReturnType<typeof mapping>;
  assert.deepEqual(stored.setBy, { id: 5, login: 'alice' });
  assert.deepEqual(stored.target, { installationId: 2, repositoryId: 20, fullName: 'beta/one' });
  assert.deepEqual(objects.keys(2), [link(20)]);
  assert.deepEqual(objects.sent.map((sent) => sent.command), ['put-link', 'put-mapping']);
  const tokens = github.calls.filter((call) => call.route.startsWith('POST /app/'));
  assert.deepEqual(tokens.map((call) => JSON.parse(call.body as string)), [{ repository_ids: [10] }, { repository_ids: [20] }]);
});

test('a mapping within one installation has no link', async () => {
  assert.equal((await save({ target: 'acme/TWO' })).status, 303);
  assert.deepEqual(objects.sent.map((sent) => sent.command), ['put-mapping']);
});

test('changing the target drops the old link, and an unchanged one stays', async () => {
  await save();
  await save();
  assert.deepEqual(objects.keys(2), [link(20)]);
  assert.equal((await save({ target: 'gamma/one' })).status, 303);
  assert.deepEqual([objects.keys(2), objects.keys(3)], [[], [link(30)]]);
  assert.equal((await save({ target: 'acme/two' })).status, 303);
  assert.deepEqual(objects.keys(3), []);
  await save();
  objects.failing.add('2 drop');
  assert.equal((await save({ target: 'gamma/one' })).status, 303);
  assert.deepEqual(objects.keys(2), [link(20)]);
});

test('a save is refused without admin of both or without Plus on both', async () => {
  const refusals: [Record<string, string>, RegExp][] = [
    [{ source: '12' }, /admin permission/],
    [{ target: 'beta/other' }, /admin permission/],
    [{ target: 'nowhere/one' }, /not installed/],
    [{ target: 'beta/absent' }, /not installed/],
    [{ source: '20' }, /not installed/],
    [{ installation: '99' }, /not installed/],
  ];
  for (const [over, reason] of refusals) {
    const answer = await save(over);
    assert.equal(answer.status, 403);
    assert.match(await answer.text(), reason);
  }
  assert.equal(objects.sent.length, 0);
});

test('a change needs a session, the Worker\'s own origin and a complete form', async () => {
  for (const path of ['/settings/mapping', '/settings/mapping/delete']) {
    for (const options of [{ origin: null }, { origin: 'https://evil.example' }, { cookie: '' }]) {
      assert.equal((await send(env, path, { form: form(), ...options })).status, 403);
    }
    for (const over of [{ function: 'other' }, { installation: '0' }, { source: '' }] as Record<string, string>[]) {
      assert.equal((await send(env, path, { form: form(over) })).status, 400);
    }
    assert.equal((await send(env, path, { form: { function: 'retest' } })).status, 400);
  }
  assert.equal((await save({ target: 'no-slash' })).status, 400);
  assert.equal((await send(env, '/settings/mapping', { form: { function: 'retest', installation: '1', source: '10' } })).status, 400);
  for (const missing of [{ GITHUB_APP_ID: undefined }, { GITHUB_APP_PRIVATE_KEY: undefined }]) {
    assert.equal((await send({ ...env, ...missing }, '/settings/mapping', { form: form() })).status, 503);
  }
  assert.equal(github.calls.length, 0);
  assert.equal(objects.sent.length, 0);
});

test('a save whose re-check fails leaves neither a mapping nor a link', async () => {
  for (const [installation, over] of [[1, {}], [2, {}], [1, { target: 'acme/two' }]] as const) {
    objects.sent = [];
    github.answers.set(`POST /app/installations/${installation}/access_tokens`, status(422));
    const answer = await save(over);
    assert.equal(answer.status, 409);
    assert.match(await answer.text(), /nothing was saved/);
    nothingStored();
    assert.ok(objects.sent.length <= 5);
    github.answers.clear();
  }
});

test('a failing object or GitHub during a change is reported', async () => {
  objects.failing.add('1 put-mapping');
  assert.equal((await save()).status, 500);
  objects.failing = new Set(['1 delete-mapping']);
  assert.equal((await remove()).status, 500);
  objects.failing.clear();
  github.answers.set('GET /user/installations', status(500));
  assert.equal((await save()).status, 502);
  assert.equal((await remove()).status, 502);
  github.answers.clear();
  github.answers.set('GET /user/installations/1/repositories', status(500));
  assert.equal((await save()).status, 502);
  assert.equal((await remove()).status, 502);
  github.answers.clear();
  github.answers.set('GET /user/installations/2/repositories', status(500));
  assert.equal((await save()).status, 502);
});

test('deleting a mapping deletes its link, and needs admin of the source', async () => {
  await save();
  assert.equal((await remove({ source: '12' })).status, 403);
  assert.equal((await remove({ installation: '99' })).status, 403);
  assert.deepEqual(objects.keys(2), [link(20)]);
  assert.equal((await remove()).status, 303);
  assert.deepEqual([objects.keys(1), objects.keys(2)], [[], []]);
  assert.equal((await remove()).status, 303);
});

const credentials = { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: privateKey };

test('a token of an installation names its repositories by id', async () => {
  const token = await installationTokenFor(credentials, 1, [10, 11], { issues: 'write' });
  assert.deepEqual(token, { ok: true, data: APP_TOKEN, status: 201 });
  assert.deepEqual(JSON.parse(github.calls[0]?.body as string), { repository_ids: [10, 11], permissions: { issues: 'write' } });
  assert.equal(github.calls.length, 1);

  assert.equal((await installationTokenFor(credentials, 1, [])).ok, false);
  const broken = await installationTokenFor({ ...credentials, GITHUB_APP_PRIVATE_KEY: 'bad' }, 1, [10]);
  assert.equal(!broken.ok && broken.reason, 'app-key-invalid');
  github.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}));
  assert.equal((await installationTokenFor(credentials, 1, [10])).ok, false);
});

test('a mapping is active only while its setter is admin of both repositories', async () => {
  const value = mapping([1, 10, 'Acme/one'], [2, 20, 'beta/one']);
  assert.equal(await mappingActive(env, value), true);
  assert.ok(github.calls.some((call) => call.route === 'GET /repos/beta/one/collaborators/alice/permission'));

  assert.equal(await mappingActive({ ...env, GITHUB_APP_ID: undefined }, value), false);
  assert.equal(await mappingActive({ ...env, GITHUB_APP_PRIVATE_KEY: undefined }, value), false);
  assert.equal(await mappingActive(env, mapping([1, 10, 'Acme/one'], [2, 99, 'beta/gone'])), false);

  const answers = [
    status(404),
    () => Response.json({ permission: 'write', user: { id: 5 } }),
    () => Response.json({ permission: 'admin', user: { id: 6 } }),
    () => new Response(''),
  ];
  for (const answer of answers) {
    github.answers.set('GET /repos/beta/one/collaborators/alice/permission', answer);
    assert.equal(await mappingActive(env, value), false);
  }
});

test('a save stops reading pages once it has found both repositories', async () => {
  github.installations = [];
  github.add(1, 'big', ...Array.from({ length: 250 }, (_, at): [number, string] => [at + 1, `r${at}`]));
  assert.equal((await save({ source: '1', target: 'big/r1' })).status, 303);
  assert.equal(github.calls.filter((call) => call.route === 'GET /user/installations/1/repositories').length, 2);
});
