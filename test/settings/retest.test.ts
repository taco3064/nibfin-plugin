import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { mappingKey, putMapping } from '../../src/settings/store.ts';
import { environment, FakeGitHub, mapping, MemoryObjects, send } from './fake.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const CONFIG = 'GET /repos/Acme/one/contents/.nibfin/settings.json';
const DISPATCH = 'POST /repos/beta/one/dispatches';
const SOURCE_PERMISSION = 'GET /repos/Acme/one/collaborators/alice/permission';
const TARGET_PERMISSION = 'GET /repos/beta/one/collaborators/alice/permission';
const SOURCE_TOKEN = 'POST /app/installations/1/access_tokens';
const TARGET_TOKEN = 'POST /app/installations/2/access_tokens';
const STORED = [SOURCE_TOKEN, CONFIG, SOURCE_PERMISSION, TARGET_TOKEN, TARGET_PERMISSION, DISPATCH];

let github: FakeGitHub;
let objects: MemoryObjects;
let env: Env;
let output: Mock<typeof console.log>;

const withLine = () =>
  Response.json({ content: Buffer.from(JSON.stringify({ verify: {} })).toString('base64') });

beforeEach(() => {
  mock.restoreAll();
  output = mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two']);
  github.add(2, 'beta', [20, 'one']);
  github.answers.set(CONFIG, withLine);
  github.answers.set(DISPATCH, () => new Response(null, { status: 204 }));
  objects = new MemoryObjects();
  env = environment(objects);
});

const save = (value = mapping([1, 10, 'Acme/one'], [2, 20, 'beta/one'])) => putMapping(1, objects.store(), value);
const routes = () => github.calls.map((call) => call.route);
const logs = (): Record<string, unknown>[] => output.mock.calls.map((call) => JSON.parse(call.arguments[0] as string));
const reasons = () => logs().map((line) => line.reason);

async function hook(event: string, payload: unknown, over: Env = env): Promise<Response> {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`;
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    new Request('https://plus.example/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': event, 'X-Hub-Signature-256': signature },
      body,
    }),
    over,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  await Promise.all(pending);
  return response;
}

const repository = { id: 10, full_name: 'Acme/one', default_branch: 'main' };
const verified = (installation = 1, over: Env = env) => hook('status', {
  sha: SHA,
  context: 'Nibfin · verify',
  state: 'success',
  branches: [{ name: 'main' }],
  repository,
  installation: { id: installation },
}, over);
const delivered = () => hook('issues', {
  action: 'closed',
  issue: { number: 7, labels: [{ name: 'delivered' }] },
  repository,
  installation: { id: 1 },
});

const dispatched = () => github.calls.filter((call) => call.route === DISPATCH)
  .map((call) => JSON.parse(call.body as string));

test('a saved mapping dispatches a verified commit to its target, with one object call and limited tokens', async () => {
  await save();
  objects.sent = [];
  assert.equal((await verified()).status, 202);
  assert.deepEqual(objects.sent, [{ id: 1, command: 'get-repositories' }]);
  assert.deepEqual(routes(), STORED);
  assert.deepEqual(
    github.calls.filter((call) => call.route.startsWith('POST /app/')).map((call) => JSON.parse(call.body as string)),
    [{ repository_ids: [10] }, { repository_ids: [20] }],
  );
  assert.deepEqual(dispatched(), [{ event_type: 'issue-delivered', client_payload: { repository: 'Acme/one', sha: SHA } }]);
  assert.deepEqual(logs(), [{
    reason: 'retest-dispatched',
    step: null,
    status: null,
    delivery: null,
    repository: 'Acme/one',
    issue: null,
    sha: SHA,
    run: null,
    target: 'beta/one',
  }]);
});

test('a mapping saved in one installation never dispatches for another', async () => {
  await save();
  await verified(2);
  assert.deepEqual(github.calls, []);
  assert.deepEqual(reasons(), ['retest-unmapped']);
});

test('an unmapped source dispatches nothing and calls no GitHub', async () => {
  await save(mapping([1, 11, 'Acme/two'], [2, 20, 'beta/one']));
  await save(mapping([1, 10, 'Acme/one'], [2, 20, 'beta/one'], 'filing'));
  await verified();
  await delivered();
  assert.deepEqual(github.calls, []);
  assert.deepEqual(reasons(), ['retest-unmapped', 'retest-unmapped']);
});

test('a deleted mapping stops the dispatch', async () => {
  await save();
  const form = { function: 'retest', installation: '1', source: '10' };
  assert.equal((await send(env, '/settings/mapping/delete', { form })).status, 303);
  github.calls = [];
  output.mock.resetCalls();
  await verified();
  assert.deepEqual(github.calls, []);
  assert.deepEqual(reasons(), ['retest-unmapped']);
});

test('removing the target repository stops the dispatch', async () => {
  const form = { function: 'retest', installation: '1', source: '10', target: 'beta/one' };
  assert.equal((await send(env, '/settings/mapping', { form })).status, 303);
  await hook('installation_repositories', { action: 'removed', installation: { id: 2 }, repositories_removed: [{ id: 20 }] });
  assert.ok(!objects.storage(1).data.has(mappingKey('retest', 10)));
  github.calls = [];
  await verified();
  assert.deepEqual(github.calls, []);
});

test('without a verification line the delivered Issue is dispatched and the commit is not', async () => {
  await save();
  github.answers.set(CONFIG, () => new Response('{}', { status: 404 }));
  await verified();
  assert.deepEqual(dispatched(), []);
  assert.deepEqual(reasons(), ['retest-left-to-other-trigger']);
  await delivered();
  assert.deepEqual(dispatched(), [{ event_type: 'issue-delivered', client_payload: { repository: 'Acme/one', issue: 7 } }]);
});

for (const [name, route] of [['source', SOURCE_PERMISSION], ['target', TARGET_PERMISSION]] as const) {
  test(`a setter who is no longer admin of the ${name}, or another account, gets nothing sent`, async () => {
    await save();
    for (const data of [{ permission: 'write', user: { id: 5 } }, { permission: 'admin', user: { id: 6 } }]) {
      output.mock.resetCalls();
      github.answers.set(route, () => Response.json(data));
      await verified();
      assert.deepEqual(reasons(), ['retest-mapping-inactive']);
    }
    assert.deepEqual(dispatched(), []);
  });
}

test('a call that keeps failing is logged with its step and status', async () => {
  await save();
  const failures = [
    [SOURCE_TOKEN, 'token'],
    [CONFIG, 'config'],
    [SOURCE_PERMISSION, 'permission'],
    [TARGET_TOKEN, 'token'],
    [TARGET_PERMISSION, 'permission'],
    [DISPATCH, 'dispatch'],
  ] as const;
  for (const [route, step] of failures) {
    const original = github.answers.get(route);
    github.answers.set(route, () => new Response('{}', { status: 502 }));
    github.calls = [];
    output.mock.resetCalls();
    await verified();
    assert.equal(routes().filter((called) => called === route).length, step === 'config' ? 2 : 4);
    assert.equal(routes().at(-1), route);
    assert.deepEqual(logs().map((line) => [line.reason, line.step, line.status]), [['github-api-failed', step, 502]]);
    if (original) github.answers.set(route, original);
    else github.answers.delete(route);
  }
});

const variables = { RETEST_SOURCES: 'acme/one, acme/two', RETEST_TARGET: 'beta/other' };

test('settings that cannot be read send nothing, whatever the variables say', async () => {
  objects.failing.add('1 get-repositories');
  await verified(1, { ...env, ...variables });
  assert.deepEqual(github.calls, []);
  assert.deepEqual(reasons(), ['retest-settings-unreadable']);
});

test('a saved mapping overrides the variables for its repository only', async () => {
  await save();
  const both = { ...env, ...variables };
  await verified(1, both);
  assert.deepEqual(routes(), STORED);

  // The other listed repository still goes by the variables, with tokens found by name.
  github.calls = [];
  github.answers.set('GET /repos/Acme/two/installation', () => new Response('{}', { status: 404 }));
  await hook('status', {
    sha: SHA,
    context: 'Nibfin · verify',
    state: 'success',
    branches: [{ name: 'main' }],
    repository: { id: 11, full_name: 'Acme/two', default_branch: 'main' },
    installation: { id: 1 },
  }, both);
  assert.equal(routes()[0], 'GET /repos/Acme/two/installation');
});
