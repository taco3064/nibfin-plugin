/* The Sentry connection on the settings page: its form, its routes and what it never shows. */
import assert from 'node:assert/strict';
import { beforeEach, mock, test, type Mock } from 'node:test';

import type { Env } from '../../src/index.ts';
import { parseConnection } from '../../src/sentry/connection.ts';
import { deleteSection, putSection } from '../../src/settings/store.ts';
import { environment, FakeGitHub, MemoryObjects, send } from './fake.ts';

const SECRET = 'sentry-client-secret';
const TOKEN = 'sentry-api-token';

let github: FakeGitHub;
let objects: MemoryObjects;
let env: Env;
let output: Mock<typeof console.log>;

beforeEach(() => {
  mock.restoreAll();
  output = mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'readonly', false]);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) => ({
  installation: '1',
  repository: '10',
  organization: 'acme',
  region: 'de',
  project: 'web',
  clientSecret: SECRET,
  ...over,
});
const full = { apiToken: TOKEN, workflow: 'deploy.yml', sourceDir: 'apps/web/src/', siteBase: '/docs/' };
const save = (over: Record<string, string> = {}) => send(env, '/settings/sentry', { form: form(over) });
const remove = (over: Record<string, string> = {}) =>
  send(env, '/settings/sentry/delete', { form: { installation: '1', repository: '10', ...over } });
const stored = () => objects.storage(1).data.get('repo:10') as { fullName: string; sections: Record<string, unknown> };
const pageText = async () => (await send(env, '/settings?installation=1')).text();
const status = (code: number) => () => new Response('{}', { status: code });

test('an admin connects Sentry and sees the webhook URL, never the secret or the token', async () => {
  const before = await pageText();
  assert.match(before, /<code>https:\/\/plus\.example\/sentry\?installation=1&amp;repository=10<\/code>/);
  assert.match(before, /action="\/settings\/sentry">/);
  assert.ok(!before.includes('<option value="sentry">'));
  assert.ok(!before.includes('Disconnect Sentry'));

  const answer = await save(full);
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get('Location'), '/settings?installation=1');
  assert.equal(stored().fullName, 'Acme/one');
  assert.deepEqual({ ...stored().sections.sentry as object, setAt: '' }, {
    organization: 'acme',
    region: 'de',
    projectSlug: 'web',
    clientSecret: SECRET,
    apiToken: TOKEN,
    verification: { workflow: 'deploy.yml', sourceDir: 'apps/web/src', siteBase: 'docs' },
    setBy: { id: 5, login: 'alice' },
    setAt: '',
  });

  const text = await pageText();
  assert.match(text, /Organization: acme<\/li><li>Region: de<\/li><li>Project: web/);
  assert.match(text, /Client secret: set<\/li><li>API token: set/);
  assert.match(text, /workflow deploy\.yml, source directory apps\/web\/src, site base docs/);
  assert.match(text, /Set by alice at /);
  assert.match(text, /Disconnect Sentry/);
  const logged = output.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  for (const secret of [SECRET, TOKEN]) assert.ok(!text.includes(secret) && !logged.includes(secret));
});

test('the API token and the verification fields are optional', async () => {
  assert.equal((await save()).status, 303);
  const text = await pageText();
  assert.match(text, /API token: not set<\/li><li>Verification: not set/);
  assert.equal((await save({ workflow: 'deploy.yaml', sourceDir: 'src' })).status, 303);
  assert.match(await pageText(), /source directory src, site base none/);
});

test('a malformed field is named and nothing is written', async () => {
  const cases: Record<string, string>[] = [
    { organization: 'Not A Slug' },
    { region: 'eu' },
    { project: '' },
    { clientSecret: '' },
    { clientSecret: 'two words' },
    { apiToken: 'two words' },
    { workflow: 'deploy.yml' },
    { sourceDir: 'src' },
    { siteBase: 'docs' },
    { workflow: '../deploy.yml', sourceDir: 'src' },
    { workflow: 'deploy.sh', sourceDir: 'src' },
    { workflow: 'deploy.yml', sourceDir: '/src' },
    { workflow: 'deploy.yml', sourceDir: 'src/../x' },
    { workflow: 'deploy.yml', sourceDir: './src' },
    { workflow: 'deploy.yml', sourceDir: 'src', siteBase: 'a/b' },
    { workflow: 'deploy.yml', sourceDir: 'src', siteBase: '..' },
  ];
  for (const over of cases) {
    const answer = await save(over);
    assert.equal(answer.status, 400, JSON.stringify(over));
    assert.ok(!(await answer.text()).includes('two words'));
  }
  assert.equal(parseConnection(new URLSearchParams()).ok, false);
  assert.equal(github.calls.length, 0);
  assert.equal(objects.sent.length, 0);
});

test('a change needs a session, the Worker\'s own origin, ids and the App configuration', async () => {
  for (const path of ['/settings/sentry', '/settings/sentry/delete']) {
    for (const options of [{ origin: null }, { origin: 'https://evil.example' }, { cookie: '' }]) {
      assert.equal((await send(env, path, { form: form(), ...options })).status, 403);
    }
    for (const over of [{ installation: '0' }, { repository: '' }] as Record<string, string>[]) {
      assert.equal((await send(env, path, { form: form(over) })).status, 400);
    }
    assert.equal((await send({ ...env, GITHUB_APP_CLIENT_ID: undefined }, path, { form: form() })).status, 503);
  }
  for (const missing of [{ GITHUB_APP_ID: undefined }, { GITHUB_APP_PRIVATE_KEY: undefined }]) {
    assert.equal((await send({ ...env, ...missing }, '/settings/sentry', { form: form() })).status, 503);
  }
  assert.equal(github.calls.length, 0);
  assert.equal(objects.sent.length, 0);
});

test('only an admin of the repository can connect or disconnect', async () => {
  await save();
  objects.sent = [];
  for (const [over, reason] of [
    [{ repository: '11' }, /admin permission/],
    [{ repository: '99' }, /not installed/],
    [{ installation: '99' }, /not installed/],
  ] as const) {
    for (const answer of [await save(over), await remove(over)]) {
      assert.equal(answer.status, 403);
      assert.match(await answer.text(), reason);
    }
  }
  assert.equal(objects.sent.length, 0);
});

test('a save whose re-check fails leaves no connection', async () => {
  github.answers.set('POST /app/installations/1/access_tokens', status(422));
  const answer = await save();
  assert.equal(answer.status, 409);
  assert.match(await answer.text(), /nothing was saved/);
  assert.deepEqual(objects.keys(1), []);
  assert.equal(objects.sent.length, 2);
});

test('disconnecting deletes the connection and keeps the other sections', async () => {
  await save();
  assert.equal((await remove()).status, 303);
  assert.deepEqual(objects.keys(1), []);
  assert.equal((await remove()).status, 303);

  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'retest', true);
  await save();
  await deleteSection(1, objects.store(), 10, 'sentry');
  assert.deepEqual(stored(), { fullName: 'Acme/one', sections: { retest: true } });
});

test('a failing object or GitHub during a change is reported', async () => {
  objects.failing.add('1 put-section');
  assert.equal((await save()).status, 500);
  objects.failing = new Set(['1 delete-section']);
  assert.equal((await remove()).status, 500);
  for (const route of ['GET /user/installations', 'GET /user/installations/1/repositories']) {
    github.answers.set(route, status(500));
    assert.equal((await save()).status, 502);
    assert.equal((await remove()).status, 502);
    github.answers.clear();
  }
});

test('what the Worker\'s variables set is shown until a connection is saved', async () => {
  env = { ...env, SENTRY_TARGET: 'acme/one', SENTRY_PROJECT_SLUG: 'legacy-site', FILING_REPOSITORY: 'acme/one', PLUS_FILING: 'log' };
  const before = await pageText();
  assert.match(before, /legacy-site[^<]*<\/code> \(from Worker variables\)/);
  assert.match(before, /e2e\.yml, mode log, list version 1 \(from Worker variables\)/);
  await save();
  assert.ok(!(await pageText()).includes('legacy-site'));
});
