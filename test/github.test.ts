import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import { sign } from '@octokit/webhooks-methods';

import { verifySignature } from '../src/github/webhook.ts';
import worker, { type Env } from '../src/index.ts';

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
  RETEST_SOURCES: 'taco3064/nibfin-core, taco3064/gh-nibfin',
  RETEST_TARGET: 'taco3064/nibfin-e2e',
};

const INSTALLATION = 'GET /repos/taco3064/nibfin-e2e/installation';
const ACCESS = 'POST /app/installations/42/access_tokens';
const DISPATCH = 'POST /repos/taco3064/nibfin-e2e/dispatches';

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

let answers: Record<string, Answer[]>;
let sent: Sent[];
let output: Mock<typeof console.log>;

/** A fake GitHub: each route answers with its queued answers in turn, repeating the last one. */
beforeEach(() => {
  mock.restoreAll();
  answers = {
    [INSTALLATION]: [json(200, { id: 42, note: BODY_MARKER })],
    [ACCESS]: [json(201, { token: TOKEN })],
    [DISPATCH]: [() => new Response(null, { status: 204 })],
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
    repository: { full_name: overrides.repository ?? 'taco3064/nibfin-core' },
  });
}

type Options = { body?: string; signature?: string | null; event?: string; env?: Env };

/** Sends a webhook, validly signed unless told otherwise, and waits for its background work. */
async function deliver(options: Options = {}) {
  const body = options.body ?? delivered();
  const signature = options.signature === undefined ? await sign(SECRET, body || ' ') : options.signature;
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
  for (const secret of [SECRET, TOKEN, BODY_MARKER, 'PRIVATE KEY', 'sha256=', ...jwts]) {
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
});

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
    { body: delivered({ repository: 'someone/else' }) },
    { body: delivered({ number: 0 }) },
    { body: delivered({ number: 1.5 }) },
    { body: delivered({ number: '7' }) },
    { body: JSON.stringify({ action: 'closed' }) },
    { env: { ...env, RETEST_SOURCES: undefined } },
  ];
  for (const options of cases) {
    const { response, pending } = await deliver(options);
    assert.equal(response.status, 200, JSON.stringify(options));
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('missing or malformed App configuration drops the event with a log line', async () => {
  const broken: Env[] = [
    { ...env, GITHUB_APP_ID: undefined },
    { ...env, GITHUB_APP_PRIVATE_KEY: undefined },
    { ...env, RETEST_TARGET: undefined },
    { ...env, RETEST_TARGET: 'taco3064/nibfin-e2e,taco3064/other' },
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
  assert.deepEqual(sent.map((call) => call.route), [INSTALLATION, ACCESS, DISPATCH]);
  const [installation, access, dispatch] = sent as [Sent, Sent, Sent];
  for (const call of sent) {
    assert.ok(call.url.startsWith('https://api.github.com/'));
    assert.equal(call.headers.get('Accept'), 'application/vnd.github+json');
    assert.equal(call.headers.get('X-GitHub-Api-Version'), '2022-11-28');
    assert.equal(call.headers.get('User-Agent'), 'nibfin-plus');
    assert.ok(call.signal instanceof AbortSignal);
  }
  const jwt = installation.headers.get('Authorization') ?? '';
  assert.match(jwt, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(JSON.parse(Buffer.from(jwt.split('.')[1] as string, 'base64url').toString()).iss, '12345');
  assert.equal(access.headers.get('Authorization'), jwt);
  assert.deepEqual(JSON.parse(access.body as string), { repositories: ['nibfin-e2e'] });
  assert.equal(dispatch.headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(dispatch.body as string), {
    event_type: 'issue-delivered',
    client_payload: { repository: 'taco3064/nibfin-core', issue: 7 },
  });
  assert.deepEqual(logs(), [dropped('retest-dispatched', null, null)]);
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

test('the source repository is matched without regard to case', async () => {
  const { response } = await deliver({ body: delivered({ repository: 'Taco3064/GH-Nibfin' }) });
  assert.equal(response.status, 202);
  assert.equal(JSON.parse(sent.at(-1)?.body as string).client_payload.repository, 'Taco3064/GH-Nibfin');
});

test('a call that fails twice and then succeeds goes on', async () => {
  answers[DISPATCH] = [failure, unreachable, ...(answers[DISPATCH] as Answer[])];
  await deliver();
  assert.deepEqual(sent.map((call) => call.route), [INSTALLATION, ACCESS, DISPATCH, DISPATCH, DISPATCH]);
  assert.deepEqual(logs(), [dropped('retest-dispatched', null, null)]);
});

for (const [route, step, before] of [
  [INSTALLATION, 'installation', []],
  [ACCESS, 'token', [INSTALLATION]],
  [DISPATCH, 'dispatch', [INSTALLATION, ACCESS]],
] as const) {
  test(`the ${step} call, always failing, is tried four times, logged and dropped`, async () => {
    answers[route] = [failure];
    const { response } = await deliver();
    assert.equal(response.status, 202);
    assert.deepEqual(sent.map((call) => call.route), [...before, route, route, route, route]);
    assert.deepEqual(logs(), [dropped('github-api-failed', step, 502)]);
    assertNothingSensitiveLogged();
  });
}

test('a network error or timeout is logged without a status', async () => {
  for (const last of [unreachable, timedOut]) {
    output.mock.resetCalls();
    sent = [];
    answers[INSTALLATION] = [failure, failure, failure, last];
    await deliver();
    assert.equal(sent.length, 4);
    assert.deepEqual(logs(), [dropped('github-api-failed', 'installation', null)]);
    assertNothingSensitiveLogged();
  }
});

test('a successful answer that is not JSON counts as a failed attempt', async () => {
  answers[INSTALLATION] = [() => new Response(BODY_MARKER)];
  await deliver();
  assert.equal(sent.length, 4);
  assert.deepEqual(logs(), [dropped('github-api-failed', 'installation', 200)]);
  assertNothingSensitiveLogged();
});

test('an answer without the expected field drops the event', async () => {
  const cases = [
    [INSTALLATION, 'installation', 200, 1],
    [ACCESS, 'token', 201, 2],
  ] as const;
  for (const [route, step, status, calls] of cases) {
    for (const data of [null, { note: BODY_MARKER }]) {
      output.mock.resetCalls();
      sent = [];
      const original = answers[route] as Answer[];
      answers[route] = [json(status, data)];
      await deliver();
      answers[route] = original;
      assert.equal(sent.length, calls);
      assert.deepEqual(logs(), [dropped('github-api-failed', step, status)]);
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

test('GET /github returns 404', async () => {
  const response = await worker.fetch(new Request('https://nibfin-plus.example/github'), env, { waitUntil: () => {} });
  assert.equal(response.status, 404);
});
