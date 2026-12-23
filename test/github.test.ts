import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import { ATTEMPT_TIMEOUT_MS, githubRequest, installationToken } from '../src/github/app.ts';
import { verifySignature } from '../src/github/webhook.ts';
import worker, { type Env } from '../src/index.ts';
import { putMapping, putSection } from '../src/settings/store.ts';
import { mapping, MemoryObjects } from './settings/fake.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const SECRET = 'test-webhook-secret';
const TOKEN = 'test-installation-token';
const BODY_MARKER = 'text-only-found-in-bodies';

const env: Env = {
  GITHUB_WEBHOOK_SECRET: SECRET,
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: privateKey,
};

const ACCESS = 'POST /app/installations/42/access_tokens';
const DISPATCH = 'POST /repos/taco3064/nibfin-e2e/dispatches';
const SOURCE_TOKEN = 'test-source-token';
const SOURCE_ACCESS = 'POST /app/installations/7/access_tokens';
const CONFIG = 'GET /repos/taco3064/nibfin-core/contents/.nibfin/settings.json';
const SOURCE_PERMISSION = 'GET /repos/taco3064/nibfin-core/collaborators/taco3064/permission';
const TARGET_PERMISSION = 'GET /repos/taco3064/nibfin-e2e/collaborators/taco3064/permission';
/** The calls that learn the source repository's mode, before anything is sent to the target. */
const SOURCE = [SOURCE_ACCESS, CONFIG];
/** The calls between a trigger and its dispatch: both admin checks and the target's token. */
const CHECKS = [SOURCE_PERMISSION, ACCESS, TARGET_PERMISSION];
const SHA = '0123456789abcdef0123456789abcdef01234567';

type Answer = () => Response;

type Sent = { route: string; url: string; headers: Headers; body: string | null; signal: AbortSignal };

const json = (status: number, data: unknown): Answer => () => Response.json(data, { status });
const failure = json(502, { message: BODY_MARKER });
const unreachable: Answer = () => {
  throw new TypeError(`fetch failed: ${BODY_MARKER}`);
};
const timedOut: Answer = () => {
  throw new DOMException(BODY_MARKER, 'TimeoutError');
};

/** The contents API's answer for a `.nibfin/settings.json` holding `text`, base64 with line breaks. */
const file = (text: string) =>
  json(200, { encoding: 'base64', content: Buffer.from(text).toString('base64').replace(/.{20}/g, '$&\n') });
const WITH_LINE = file(JSON.stringify({ verify: { test: { workflow: 'ci.yml' } }, note: `${BODY_MARKER} · é` }));
const noFile = json(404, { message: BODY_MARKER });

let answers: Record<string, Answer[]>;
let sent: Sent[];
let output: Mock<typeof console.log>;

/** A fake GitHub: each route answers with its queued answers in turn, repeating the last one. */
beforeEach(async () => {
  mock.restoreAll();
  const objects = new MemoryObjects();
  env.INSTALLATIONS = objects;
  // `taco3064` maps the source repository to its target.
  await putMapping(7, objects.store(), {
    ...mapping([7, 100, 'taco3064/nibfin-core'], [42, 200, 'taco3064/nibfin-e2e']),
    setBy: { id: 5, login: 'taco3064' },
  });
  const admin = json(200, { permission: 'admin', user: { id: 5 }, note: BODY_MARKER });
  answers = {
    [ACCESS]: [json(201, { token: TOKEN, note: BODY_MARKER })],
    [DISPATCH]: [() => new Response(null, { status: 204 })],
    [SOURCE_ACCESS]: [json(201, { token: SOURCE_TOKEN })],
    [CONFIG]: [noFile],
    [SOURCE_PERMISSION]: [admin],
    [TARGET_PERMISSION]: [admin],
  };
  sent = [];
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = `${init.method} ${new URL(url).pathname}`;
    sent.push({
      route,
      url,
      headers: new Headers(init.headers),
      body: (init.body as string | undefined) ?? null,
      signal: init.signal as AbortSignal,
    });
    const queue = answers[route];
    assert.ok(queue, `unexpected call: ${route}`);
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    return (answer as Answer)();
  });
  output = mock.method(console, 'log', () => {});
});

function delivered(overrides: { action?: string; labels?: unknown; repository?: string; number?: unknown } = {}): string {
  return JSON.stringify({
    action: overrides.action ?? 'closed',
    issue: {
      number: 'number' in overrides ? overrides.number : 7,
      body: BODY_MARKER,
      labels: 'labels' in overrides ? overrides.labels : [{ name: 'bug' }, { name: 'delivered' }],
    },
    repository: { id: 100, full_name: overrides.repository ?? 'taco3064/nibfin-core' },
    installation: { id: 7 },
  });
}

type Options = { body?: string; signature?: string | null; event?: string; env?: Env };

const sign = (secret: string, body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/** Sends a webhook, validly signed unless told otherwise, and waits for its background work. */
async function deliver(options: Options = {}) {
  const body = options.body ?? delivered();
  const signature = options.signature === undefined ? sign(SECRET, body || ' ') : options.signature;
  const headers = new Headers({ 'X-GitHub-Event': options.event ?? 'issues', 'X-GitHub-Delivery': 'delivery-1' });
  if (signature !== null) headers.set('X-Hub-Signature-256', signature);
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    new Request('https://nibfin-plus.example/github', { method: 'POST', headers, body }),
    options.env ?? env,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  const callsAtAnswer = sent.length;
  await Promise.all(pending);
  return { response, pending, callsAtAnswer, signature };
}

function logs(): Record<string, unknown>[] {
  return output.mock.calls.map((call) => JSON.parse(call.arguments[0] as string));
}

function assertNothingSensitiveLogged(): void {
  const text = output.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  const jwts = sent.map((call) => call.headers.get('Authorization')?.replace('Bearer ', '') ?? '');
  for (const secret of [SECRET, TOKEN, SOURCE_TOKEN, BODY_MARKER, 'PRIVATE KEY', 'sha256=', ...jwts]) {
    assert.ok(!secret || !text.includes(secret), `logged: ${secret}`);
  }
}

const dropped = (reason: string, step: string | null, status: number | null) => ({
  reason,
  step,
  status,
  delivery: 'delivery-1',
  repository: 'taco3064/nibfin-core',
  issue: 7,
  sha: null,
  run: null,
});

/** A line about the dispatch itself, which also names the target. */
const sentLine = (line: Record<string, unknown>) => ({ ...line, target: 'taco3064/nibfin-e2e' });

const verifiedLine = (reason: string, step: string | null = null, status: number | null = null) => ({
  ...dropped(reason, step, status),
  issue: null,
  sha: SHA,
});

/** The routes of a retest for a source without `.nibfin/settings.json`, whose read is attempted twice. */
const NO_FILE = [...SOURCE, CONFIG];

test('a missing, malformed or wrong signature gets 401 and no effect', async () => {
  const wrong = await sign('another-secret', delivered());
  for (const signature of [null, '', 'sha256=', 'sha256=zz', 'sha1=abc', wrong]) {
    const { response, pending } = await deliver({ signature });
    assert.equal(response.status, 401, String(signature));
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('an empty body gets 401', async () => {
  const { response } = await deliver({ body: '' });
  assert.equal(response.status, 401);
});

test('a signature check that throws counts as a mismatch', async () => {
  assert.equal(await verifySignature('', 'body', `sha256=${'0'.repeat(64)}`), false);
});

test('a missing webhook secret gets 500 and is logged', async () => {
  const { response } = await deliver({ env: { ...env, GITHUB_WEBHOOK_SECRET: undefined } });
  assert.equal(response.status, 500);
  assert.equal(sent.length, 0);
  assert.deepEqual(logs(), [{ ...dropped('webhook-secret-missing', null, null), repository: null, issue: null }]);
  assertNothingSensitiveLogged();
});

test('a signed body that is not JSON gets 400', async () => {
  const { response } = await deliver({ body: BODY_MARKER });
  assert.equal(response.status, 400);
  assert.equal(sent.length, 0);
});

test('signed events that do not match are ignored', async () => {
  const cases: Options[] = [
    { event: 'ping', body: '{"zen":"hi"}' },
    { event: 'pull_request' },
    { body: 'null' },
    { body: delivered({ action: 'reopened' }) },
    { body: delivered({ labels: [{ name: 'bug' }, null] }) },
    { body: delivered({ labels: undefined }) },
    { body: JSON.stringify({ ...JSON.parse(delivered()), installation: undefined }) },
    { body: JSON.stringify({ ...JSON.parse(delivered()), repository: { full_name: 'taco3064/nibfin-core' } }) },
    { body: delivered({ number: 0 }) },
    { body: delivered({ number: 1.5 }) },
    { body: delivered({ number: '7' }) },
    { body: JSON.stringify({ action: 'closed' }) },
  ];
  for (const options of cases) {
    const { response, pending } = await deliver(options);
    assert.equal(response.status, 200, JSON.stringify(options));
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a Worker Proposal dispatch is answered like any event Plus does not use', async () => {
  const body = JSON.stringify({
    action: 'nibfin-proposal-updated',
    sender: { login: 'nibfin[bot]' },
    client_payload: { project: { id: 'p', name: 'n' }, version: 2, previous: 1, added: [], changed: [], deleted: [] },
    repository: { id: 10, full_name: 'Acme/one', owner: { id: 5, login: 'alice', type: 'User' } },
    installation: { id: 1 },
  });
  const { response, pending } = await deliver({ event: 'repository_dispatch', body });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ignored');
  assert.equal(pending.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a verification line in the old root file is not read', async () => {
  answers['GET /repos/taco3064/nibfin-core/contents/.nibfin.json'] = [WITH_LINE];
  await deliver();
  assert.deepEqual(sent.map((call) => call.route), [...NO_FILE, ...CHECKS, DISPATCH]);
});

test('missing or malformed App configuration drops the event with a log line', async () => {
  const broken: Env[] = [
    { ...env, GITHUB_APP_ID: undefined },
    { ...env, GITHUB_APP_PRIVATE_KEY: undefined },
    { ...env, INSTALLATIONS: undefined },
  ];
  for (const incomplete of broken) {
    const { response, pending } = await deliver({ env: incomplete });
    assert.equal(response.status, 200);
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(logs(), broken.map(() => dropped('app-config-missing', null, null)));
  assertNothingSensitiveLogged();
});

test('a delivered Issue is answered with 202 and dispatched to the target', async () => {
  const { response, pending } = await deliver();
  assert.equal(response.status, 202);
  assert.equal(pending.length, 1);
  assert.deepEqual(sent.map((call) => call.route), [...NO_FILE, ...CHECKS, DISPATCH]);
  for (const call of sent) {
    assert.ok(call.url.startsWith('https://api.github.com/'));
    assert.equal(call.headers.get('Accept'), 'application/vnd.github+json');
    assert.equal(call.headers.get('X-GitHub-Api-Version'), '2022-11-28');
    assert.equal(call.headers.get('User-Agent'), 'nibfin-plus');
    assert.ok(call.signal instanceof AbortSignal);
  }
  const [access, dispatch] = [sent[NO_FILE.length + 1] as Sent, sent.at(-1) as Sent];
  const jwt = access.headers.get('Authorization') ?? '';
  assert.match(jwt, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(JSON.parse(Buffer.from(jwt.split('.')[1] as string, 'base64url').toString()).iss, '12345');
  assert.deepEqual(JSON.parse(access.body as string), { repository_ids: [200] });
  assert.equal(dispatch.headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(dispatch.body as string), {
    event_type: 'issue-delivered',
    client_payload: { repository: 'taco3064/nibfin-core', issue: 7 },
  });
  assert.deepEqual(logs(), [sentLine(dropped('retest-dispatched', null, null))]);
  assertNothingSensitiveLogged();
});

test('the webhook is answered without waiting for GitHub', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  mock.method(globalThis, 'fetch', async () => {
    await held;
    return new Response(null, { status: 500 });
  });
  const pending: Promise<unknown>[] = [];
  const body = delivered();
  const response = await worker.fetch(
    new Request('https://nibfin-plus.example/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': await sign(SECRET, body) },
      body,
    }),
    env,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  assert.equal(response.status, 202);
  assert.equal(output.mock.callCount(), 0);
  release();
  await Promise.all(pending);
  assert.equal(output.mock.callCount(), 1);
});

test('a call that fails twice and then succeeds goes on', async () => {
  answers[DISPATCH] = [failure, unreachable, ...(answers[DISPATCH] as Answer[])];
  await deliver();
  assert.deepEqual(sent.map((call) => call.route), [...NO_FILE, ...CHECKS, DISPATCH, DISPATCH, DISPATCH]);
  assert.deepEqual(logs(), [sentLine(dropped('retest-dispatched', null, null))]);
});

for (const [route, step, before, line] of [
  [ACCESS, 'token', [SOURCE_PERMISSION], dropped],
  [TARGET_PERMISSION, 'permission', [SOURCE_PERMISSION, ACCESS], dropped],
  [DISPATCH, 'dispatch', CHECKS, (...args: Parameters<typeof dropped>) => sentLine(dropped(...args))],
] as const) {
  test(`the ${step} call, always failing, is tried four times, logged and dropped`, async () => {
    answers[route] = [failure];
    const { response } = await deliver();
    assert.equal(response.status, 202);
    assert.deepEqual(sent.map((call) => call.route), [...NO_FILE, ...before, route, route, route, route]);
    assert.deepEqual(logs(), [line('github-api-failed', step, 502)]);
    assertNothingSensitiveLogged();
  });
}

/** The calls made before the target's token is asked for. */
const BEFORE_TARGET = NO_FILE.length + 1;

test('a network error or timeout is logged without a status', async () => {
  for (const last of [unreachable, timedOut]) {
    output.mock.resetCalls();
    sent = [];
    answers[ACCESS] = [failure, failure, failure, last];
    await deliver();
    assert.equal(sent.length, BEFORE_TARGET + 4);
    assert.deepEqual(logs(), [dropped('github-api-failed', 'token', null)]);
    assertNothingSensitiveLogged();
  }
});

test('a successful answer that is not JSON counts as a failed attempt', async () => {
  answers[ACCESS] = [() => new Response(BODY_MARKER)];
  await deliver();
  assert.equal(sent.length, BEFORE_TARGET + 4);
  assert.deepEqual(logs(), [dropped('github-api-failed', 'token', 200)]);
  assertNothingSensitiveLogged();
});

test('an answer without the expected field drops the event', async () => {
  for (const [route, calls] of [[SOURCE_ACCESS, 1], [ACCESS, BEFORE_TARGET + 1]] as const) {
    for (const data of [null, { note: BODY_MARKER }]) {
      output.mock.resetCalls();
      sent = [];
      const original = answers[route] as Answer[];
      answers[route] = [json(201, data)];
      await deliver();
      answers[route] = original;
      assert.equal(sent.length, calls);
      assert.deepEqual(logs(), [dropped('github-api-failed', 'token', 201)]);
      assertNothingSensitiveLogged();
    }
  }
});

test('a key the library rejects is logged and no call is made', async () => {
  const { response } = await deliver({ env: { ...env, GITHUB_APP_PRIVATE_KEY: 'not-a-key' } });
  assert.equal(response.status, 202);
  assert.equal(sent.length, 0);
  assert.deepEqual(logs(), [dropped('app-key-invalid', null, null)]);
  assert.ok(!String(output.mock.calls[0]?.arguments[0]).includes('not-a-key'));
});

function status(over: Record<string, unknown> & { repository?: string } = {}): string {
  const { repository, ...fields } = over;
  return JSON.stringify({
    sha: SHA,
    context: 'Nibfin · verify',
    state: 'success',
    description: BODY_MARKER,
    branches: [{ name: 'release' }, { name: 'trunk' }],
    repository: { id: 100, full_name: repository ?? 'taco3064/nibfin-core', default_branch: 'trunk' },
    installation: { id: 7 },
    ...fields,
  });
}

const verified = (options: Options = {}) => deliver({ event: 'status', body: status(), ...options });

test('a verified commit of a repository with a verification line is dispatched with its sha', async () => {
  answers[CONFIG] = [WITH_LINE];
  const { response, callsAtAnswer } = await verified();
  assert.equal(response.status, 202);
  assert.equal(callsAtAnswer, 0);
  assert.deepEqual(sent.map((call) => call.route), [...SOURCE, ...CHECKS, DISPATCH]);
  assert.deepEqual(JSON.parse(sent[0]?.body as string), { repository_ids: [100] });
  assert.equal(sent[1]?.url, 'https://api.github.com/repos/taco3064/nibfin-core/contents/.nibfin/settings.json');
  assert.equal(sent[1]?.headers.get('Authorization'), `Bearer ${SOURCE_TOKEN}`);
  assert.equal(sent.at(-1)?.headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(sent.at(-1)?.body as string), {
    event_type: 'issue-delivered',
    client_payload: { repository: 'taco3064/nibfin-core', sha: SHA },
  });
  assert.deepEqual(logs(), [sentLine(verifiedLine('retest-dispatched'))]);
  assertNothingSensitiveLogged();
});

test('other statuses are ignored without a GitHub call', async () => {
  const bodies = [
    status({ state: 'pending' }),
    status({ state: 'failure' }),
    status({ state: 'error' }),
    status({ context: 'ci/build' }),
    status({ branches: [{ name: 'release' }, null] }),
    status({ branches: [] }),
    status({ branches: undefined }),
    JSON.stringify({ ...JSON.parse(status()), installation: { id: 0 } }),
    status({ sha: SHA.slice(1) }),
    status({ sha: SHA.toUpperCase() }),
    status({ sha: undefined }),
    JSON.stringify({ ...JSON.parse(status()), repository: undefined }),
    JSON.stringify({ ...JSON.parse(status()), repository: { full_name: 'taco3064/nibfin-core' } }),
    'null',
  ];
  for (const body of bodies) {
    const { response, pending } = await verified({ body });
    assert.equal(await response.text(), 'ignored', body);
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a delivered Issue of a repository with a verification line dispatches nothing', async () => {
  answers[CONFIG] = [WITH_LINE];
  const { response } = await deliver();
  assert.equal(response.status, 202);
  assert.deepEqual(sent.map((call) => call.route), SOURCE);
  assert.deepEqual(logs(), [dropped('retest-left-to-other-trigger', null, null)]);
  assertNothingSensitiveLogged();
});

for (const [name, config, reads] of [
  ['`waitForCi: true`', file(JSON.stringify({ waitForCi: true, verify: {} })), 1],
  ['no `verify`', file('{"waitForCi":false}'), 1],
  ['a `verify` that is not an object', file('{"verify":true}'), 1],
  ['a `verify` that is a list', file('{"verify":[]}'), 1],
  ['a `null` file', file('null'), 1],
  ['an unparsable file', file(BODY_MARKER), 1],
  ['an answer without content', json(200, null), 1],
  ['no file', noFile, 2],
] as const) {
  test(`with ${name}, the closed Issue triggers and the verified commit does not`, async () => {
    answers[CONFIG] = [config];
    const read = [SOURCE_ACCESS, ...Array<string>(reads).fill(CONFIG)];

    await verified();
    assert.deepEqual(sent.map((call) => call.route), read);
    assert.deepEqual(logs(), [verifiedLine('retest-left-to-other-trigger')]);

    sent = [];
    output.mock.resetCalls();
    await deliver();
    assert.deepEqual(sent.map((call) => call.route), [...read, ...CHECKS, DISPATCH]);
    assert.deepEqual(JSON.parse(sent.at(-1)?.body as string).client_payload, {
      repository: 'taco3064/nibfin-core',
      issue: 7,
    });
    assert.deepEqual(logs(), [sentLine(dropped('retest-dispatched', null, null))]);
    assertNothingSensitiveLogged();
  });
}

test('a config read that fails twice drops either event as unknown mode', async () => {
  for (const [last, status] of [[failure, 502], [timedOut, null]] as const) {
    for (const [send, line] of [
      [verified, verifiedLine('github-api-failed', 'config', status)],
      [deliver, dropped('github-api-failed', 'config', status)],
    ] as const) {
      sent = [];
      output.mock.resetCalls();
      answers[CONFIG] = [last];
      await send();
      assert.deepEqual(sent.map((call) => call.route), [...SOURCE, CONFIG]);
      assert.deepEqual(logs(), [line]);
      assertNothingSensitiveLogged();
    }
  }
});

test('a source token that cannot be got drops the event before the config read', async () => {
  answers[SOURCE_ACCESS] = [failure];
  await verified();
  assert.deepEqual(sent.map((call) => call.route), Array<string>(4).fill(SOURCE_ACCESS));
  assert.deepEqual(logs(), [verifiedLine('github-api-failed', 'token', 502)]);
  assertNothingSensitiveLogged();
});

test('GET /github returns 404', async () => {
  const response = await worker.fetch(new Request('https://nibfin-plus.example/github'), env, { waitUntil: () => {} });
  assert.equal(response.status, 404);
});

/** Saves a filing setting for repository 70 of `installation`, set by `login`. */
async function saveFiling(installation: number, login: string, over: Record<string, unknown> = {}): Promise<void> {
  await putSection(installation, (env.INSTALLATIONS as MemoryObjects).store(), { id: 70, fullName: 'acme/site' }, 'filing', {
    workflow: '.github/workflows/ci.yml',
    mode: 'write',
    format: 2,
    setBy: { id: installation, login },
    setAt: '2026-12-10T00:00:00.000Z',
    ...over,
  });
}

/** The setting the runs of `completed` are filed by: its installation's, for the e2e workflow. */
const saveE2eFiling = (over: Record<string, unknown> = {}) =>
  saveFiling(7, 'taco3064', { workflow: '.github/workflows/e2e.yml', format: 1, ...over });

function completed(over: { action?: string; repository?: string; run?: Record<string, unknown> } = {}) {
  return JSON.stringify({
    action: over.action ?? 'completed',
    installation: { id: 7 },
    repository: { id: 70, full_name: over.repository ?? 'taco3064/nibfin-e2e' },
    workflow_run: {
      id: 500,
      run_attempt: 1,
      path: '.github/workflows/e2e.yml',
      head_repository: { id: 70 },
      conclusion: 'cancelled',
      run_started_at: '2026-11-27T09:00:00Z',
      created_at: '2026-11-27T08:00:00Z',
      display_title: 'e2e · manual',
      html_url: 'https://github.com/taco3064/nibfin-e2e/actions/runs/500',
      ...over.run,
    },
  });
}

type Handoff = { name: string; body: string };

/** A job namespace that records what it was asked and answers with `answer`. */
function namespace(answer: () => Response | Promise<Response>) {
  const handoffs: Handoff[] = [];
  const names: string[] = [];
  const jobs: NonNullable<Env['FILING_JOB']> = {
    idFromName: (name) => ({ name }),
    get: (id) => ({
      fetch: async (request) => {
        names.push((id as { name: string }).name);
        handoffs.push({ name: request.method, body: await request.text() });
        return answer();
      },
    }),
  };
  return { jobs, handoffs, names };
}

const runEvent = (options: Options = {}) => deliver({ event: 'workflow_run', body: completed(), ...options });

const filingLine = (reason: string) => ({
  reason,
  step: null,
  status: null,
  delivery: 'delivery-1',
  repository: 'taco3064/nibfin-e2e',
  issue: null,
  sha: null,
  run: 500,
});

test('a completed e2e run is answered with 202 and handed to its job, without a GitHub call', async () => {
  await saveE2eFiling();
  const { jobs, handoffs, names } = namespace(() => new Response('accepted', { status: 202 }));
  const { response } = await runEvent({ env: { ...env, FILING_JOB: jobs } });
  assert.equal(response.status, 202);
  assert.equal(sent.length, 0);
  assert.deepEqual(names, ['inst:7:70#500#1']);
  assert.deepEqual(handoffs.map((h) => h.name), ['POST']);
  assert.deepEqual(JSON.parse(handoffs[0]?.body as string), {
    repository: 'taco3064/nibfin-e2e',
    delivery: 'delivery-1',
    run: {
      id: 500,
      attempt: 1,
      since: '2026-11-27T09:00:00Z',
      url: 'https://github.com/taco3064/nibfin-e2e/actions/runs/500',
      title: 'e2e · manual',
    },
    assignee: 'taco3064',
    setter: { id: 7, login: 'taco3064' },
    mode: 'write',
    installationId: 7,
    repositoryId: 70,
    workflow: '.github/workflows/e2e.yml',
    format: 1,
  });
  assert.equal(output.mock.callCount(), 0);
  assert.ok(!handoffs[0]?.body.includes(privateKey));
});

test('the job is keyed by the installation, repository, run and attempt, and carries the mode', async () => {
  await saveE2eFiling({ mode: 'log' });
  const { jobs, handoffs, names } = namespace(() => new Response('accepted', { status: 202 }));
  const body = completed({
    run: { run_attempt: 3, run_started_at: 'soon', display_title: undefined, html_url: undefined },
  });
  const { response } = await runEvent({ body, env: { ...env, FILING_JOB: jobs } });
  assert.equal(response.status, 202);
  assert.deepEqual(names, ['inst:7:70#500#3']);
  const input = JSON.parse(handoffs[0]?.body as string);
  assert.equal(input.mode, 'log');
  // Without a start of the attempt, the run's creation bounds the filing reads.
  assert.equal(input.run.since, '2026-11-27T08:00:00Z');
  assert.equal(input.run.url, 'https://github.com/taco3064/nibfin-e2e/actions/runs/500');
  assert.equal(input.run.title, undefined);
});

test('the webhook is answered before the handoff completes', async () => {
  await saveE2eFiling();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { jobs } = namespace(async () => {
    await held;
    return new Response('accepted', { status: 202 });
  });
  const pending: Promise<unknown>[] = [];
  const body = completed();
  // The answer comes back while the handoff is still held.
  const response = await worker.fetch(
    new Request('https://nibfin-plus.example/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'workflow_run', 'X-Hub-Signature-256': await sign(SECRET, body) },
      body,
    }),
    { ...env, FILING_JOB: jobs },
    { waitUntil: (promise) => void pending.push(promise) },
  );
  assert.equal(response.status, 202);
  assert.equal(pending.length, 1);
  release();
  await Promise.all(pending);
  assert.equal(sent.length, 0);
});

test('a handoff that fails is logged with a fixed reason', async () => {
  await saveE2eFiling();
  const answers: (() => Response)[] = [
    () => new Response('boom', { status: 500 }),
    () => {
      throw new Error(BODY_MARKER);
    },
  ];
  for (const answer of answers) {
    output.mock.resetCalls();
    const { jobs } = namespace(answer);
    const { response } = await runEvent({ env: { ...env, FILING_JOB: jobs } });
    assert.equal(response.status, 202);
    assert.deepEqual(logs(), [filingLine('filing-job-unreachable')]);
    assertNothingSensitiveLogged();
  }
});

test('workflow_run events that are not of a completed run hand nothing off and log nothing', async () => {
  const cases: Options[] = [
    { body: 'null' },
    { body: completed({ action: 'requested' }) },
    { body: completed({ action: 'in_progress' }) },
    { body: JSON.stringify({ action: 'completed' }) },
    { body: JSON.stringify({ action: 'completed', repository: { full_name: 'taco3064/nibfin-e2e' } }) },
    { body: completed({ run: { id: 0 } }) },
    { body: completed({ run: { id: '500' } }) },
    { body: completed({ run: { run_attempt: undefined } }) },
    { event: 'issues' },
  ];
  const { jobs, handoffs } = namespace(() => new Response('accepted', { status: 202 }));
  for (const options of cases) {
    const { response, pending } = await runEvent({ ...options, env: { ...env, FILING_JOB: jobs } });
    assert.equal(response.status, 200, JSON.stringify(options));
    assert.equal(await response.text(), 'ignored');
    assert.equal(pending.length, 0);
  }
  assert.equal(handoffs.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a completed run no setting names is accepted, and then left without a handoff or a log line', async () => {
  const { jobs, handoffs } = namespace(() => new Response('accepted', { status: 202 }));
  const accepted = async (body = completed()) => {
    const { response } = await runEvent({ body, env: { ...env, FILING_JOB: jobs } });
    assert.equal(response.status, 202, body);
  };
  // Nothing is saved.
  await accepted();
  await saveE2eFiling();
  await accepted(completed({ run: { path: '.github/workflows/ci.yml' } }));
  // The setting is another installation's.
  await accepted(JSON.stringify({ ...JSON.parse(completed()), installation: { id: 8 } }));
  for (const mode of ['off', 'Write', undefined]) {
    await saveE2eFiling({ mode });
    await accepted();
  }
  assert.equal(handoffs.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a completed run without a start time is ignored', async () => {
  await saveE2eFiling();
  const { jobs, handoffs } = namespace(() => new Response('accepted', { status: 202 }));
  const body = completed({ run: { run_started_at: undefined, created_at: 'never' } });
  const { response, pending } = await runEvent({ body, env: { ...env, FILING_JOB: jobs } });
  assert.equal(await response.text(), 'ignored');
  assert.equal(pending.length, 0);
  assert.equal(handoffs.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('missing App configuration or job binding drops a completed run with a log line', async () => {
  const { jobs } = namespace(() => new Response('accepted', { status: 202 }));
  const broken = [
    { GITHUB_APP_ID: undefined, FILING_JOB: jobs },
    { GITHUB_APP_PRIVATE_KEY: undefined, FILING_JOB: jobs },
    { FILING_JOB: undefined },
    { INSTALLATIONS: undefined, FILING_JOB: jobs },
  ];
  for (const incomplete of broken) {
    const { response, pending } = await runEvent({ env: { ...env, ...incomplete } });
    assert.equal(response.status, 200);
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(logs(), broken.map(() => filingLine('app-config-missing')));
});

const ownRun = (installation: number, run: Record<string, unknown> = {}) => {
  const payload = JSON.parse(completed({
    repository: 'acme/site',
    run: { path: '.github/workflows/ci.yml', head_repository: { id: 70 }, ...run },
  }));
  return JSON.stringify({ ...payload, installation: { id: installation } });
};

test('two installations each file only by their own setting, with their own setter', async () => {
  await saveFiling(1, 'ann');
  await saveFiling(2, 'bob', { mode: 'log', format: 1 });
  const { jobs, handoffs, names } = namespace(() => new Response('accepted', { status: 202 }));
  for (const installation of [1, 2, 3]) {
    const { response } = await runEvent({ body: ownRun(installation), env: { ...env, FILING_JOB: jobs } });
    assert.equal(response.status, 202);
  }
  assert.deepEqual(names, ['inst:1:70#500#1', 'inst:2:70#500#1']);
  const inputs = handoffs.map((h) => JSON.parse(h.body));
  assert.deepEqual(inputs.map((i) => [i.installationId, i.assignee, i.setter, i.mode, i.format]), [
    [1, 'ann', { id: 1, login: 'ann' }, 'write', 2],
    [2, 'bob', { id: 2, login: 'bob' }, 'log', 1],
  ]);
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a saved setting files only its workflow, and never a fork\'s run', async () => {
  await saveFiling(1, 'ann');
  const { jobs, handoffs } = namespace(() => new Response('accepted', { status: 202 }));
  const options = { env: { ...env, FILING_JOB: jobs } };
  await runEvent({ ...options, body: ownRun(1, { path: '.github/workflows/e2e.yml' }) });
  await runEvent({ ...options, body: ownRun(1, { head_repository: { id: 71 } }) });
  assert.equal(output.mock.callCount(), 0);
  await runEvent({ ...options, body: ownRun(1, { head_repository: null }) });
  assert.deepEqual(logs(), [{ ...filingLine('filing-event-unusable'), repository: 'acme/site' }]);
  await saveFiling(1, 'ann', { mode: 'off' });
  await runEvent({ ...options, body: ownRun(1) });
  assert.equal(handoffs.length, 0);
});

test('settings that cannot be read drop the run', async () => {
  await saveE2eFiling();
  (env.INSTALLATIONS as MemoryObjects).failing.add('* get-repositories');
  const { jobs, handoffs } = namespace(() => new Response('accepted', { status: 202 }));
  await runEvent({ env: { ...env, FILING_JOB: jobs } });
  assert.equal(handoffs.length, 0);
  assert.deepEqual(logs(), [filingLine('filing-settings-unreadable')]);
});

test('a call is bounded by the short time limit unless it names another', async () => {
  const timeout = mock.method(AbortSignal, 'timeout');
  answers['GET /one'] = [json(200, {})];
  const call = { step: 'filing', method: 'GET', path: '/one', bearer: TOKEN } as const;
  await githubRequest(call);
  await githubRequest({ ...call, timeoutMs: 5 });
  assert.deepEqual(timeout.mock.calls.map((c) => c.arguments[0]), [ATTEMPT_TIMEOUT_MS, 5]);
});

test('an installation-wide token is found by repository name, and reaches only the permissions named', async () => {
  const lookup = 'GET /repos/taco3064/nibfin-e2e/installation';
  const access = { permissions: { issues: 'write' } } as const;
  const get = (key = privateKey) =>
    installationToken({ GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: key }, 'taco3064/nibfin-e2e', access);

  answers[lookup] = [json(200, { id: 42 })];
  assert.deepEqual(await get(), { ok: true, data: TOKEN, status: 201 });
  assert.deepEqual(sent.map((call) => call.route), [lookup, ACCESS]);
  assert.deepEqual(JSON.parse(sent[1]?.body as string), access);

  assert.deepEqual(await get('not-a-key'), { ok: false, reason: 'app-key-invalid', step: null, status: null });
  answers[ACCESS] = [json(201, null)];
  assert.deepEqual(await get(), { ok: false, reason: 'github-api-failed', step: 'token', status: 201 });
  answers[ACCESS] = [failure];
  assert.deepEqual(await get(), { ok: false, reason: 'github-api-failed', step: 'token', status: 502 });
  answers[lookup] = [json(200, null)];
  assert.deepEqual(await get(), { ok: false, reason: 'github-api-failed', step: 'installation', status: 200 });
  answers[lookup] = [failure];
  assert.deepEqual(await get(), { ok: false, reason: 'github-api-failed', step: 'installation', status: 502 });
});
