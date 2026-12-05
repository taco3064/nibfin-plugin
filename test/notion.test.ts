import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../src/index.ts';
import { readState } from '../src/proposal/index.ts';
import { FakeGate } from './filing/fake.ts';
import { E2E } from './filing/helpers.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const PAGE = '40006b64-4a20-80da-b1a8-c2e562f95373';
const SECRET = 'secret_fake-verification-token';
const TOKEN = 'test-installation-token';
const INSTALLATION = `/repos/${E2E}/installation`;
const ACCESS = '/app/installations/42/access_tokens';

const env: Env = {
  NOTION_VERIFICATION_TOKEN: SECRET,
  NOTION_PAGE_ID: PAGE,
  PROPOSAL_REPOSITORY: E2E,
  PROPOSAL_ASSIGNEE: 'taco3064',
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: privateKey,
};
const unset: Env = { ...env, NOTION_VERIFICATION_TOKEN: undefined };

let gate: FakeGate;
let sent: { method: string; path: string; auth: string | null }[];
/** Paths that always answer 502. */
let failing: Set<string>;
let output: Mock<typeof console.log>;

/** A fake GitHub: the App's token calls, and every other call answered by the in-memory Issues. */
beforeEach(() => {
  mock.restoreAll();
  gate = new FakeGate();
  sent = [];
  failing = new Set();
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    const method = init.method as string;
    sent.push({ method, path: pathname, auth: new Headers(init.headers).get('Authorization') });
    if (failing.has(pathname)) return Response.json({ message: 'response-body-text' }, { status: 502 });
    if (pathname === INSTALLATION) return Response.json({ id: 42 });
    if (pathname === ACCESS) return Response.json({ token: TOKEN }, { status: 201 });
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const { data } = await gate.rest(method, pathname + search, body);
    return Response.json(data);
  });
  output = mock.method(console, 'log', () => {});
});

const sign = (body: string, key = SECRET) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

function event(over: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    timestamp: '2026-11-27T09:02:03+08:00',
    type: 'page.content_updated',
    attempt_number: 1,
    entity: { id: PAGE, type: 'page' },
    data: { updated_blocks: [{ id: 'block-1', type: 'block' }, { id: 7 }, null, { id: 'block-2' }] },
    ...over,
  };
}

type Options = { env?: Env; signature?: string | null; method?: string };

/** Sends a webhook, validly signed unless told otherwise, and waits for its background work. */
async function send(payload: unknown, options: Options = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const signature = options.signature === undefined ? sign(body) : options.signature;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (signature !== null) headers.set('X-Notion-Signature', signature);
  const pending: Promise<unknown>[] = [];
  const method = options.method ?? 'POST';
  const response = await worker.fetch(
    new Request('https://nibfin-plus.example/notion', { method, headers, body: method === 'GET' ? undefined : body }),
    options.env ?? env,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  const callsAtAnswer = sent.length;
  await Promise.all(pending);
  return { status: response.status, text: await response.text(), pending, callsAtAnswer, body, signature };
}

const lines = () => output.mock.calls.map((call) => String(call.arguments[0]));
const logs = (): Record<string, unknown>[] => lines().map((line) => JSON.parse(line));

function assertNothingSensitiveLogged(...extra: string[]): void {
  const text = lines().join('\n');
  const bearers = sent.map((call) => call.auth?.replace('Bearer ', '') ?? '');
  for (const secret of [SECRET, TOKEN, 'PRIVATE KEY', 'sha256=', 'response-body-text', ...bearers, ...extra]) {
    assert.ok(!secret || !text.includes(secret), `logged: ${secret}`);
  }
}

function assertNothingDone(pending: Promise<unknown>[]): void {
  assert.equal(pending.length, 0);
  assert.equal(sent.length, 0);
}

test('handshake: with the secret unset or empty, the verification token is logged and answered 200', async () => {
  for (const secret of [undefined, '']) {
    output.mock.resetCalls();
    const result = await send(
      { verification_token: 'secret_from_notion' },
      { env: { ...unset, NOTION_VERIFICATION_TOKEN: secret }, signature: null },
    );
    assert.deepEqual([result.status, result.text], [200, '']);
    assert.deepEqual(logs(), [{ reason: 'notion-verification-token', verification_token: 'secret_from_notion' }]);
    assertNothingDone(result.pending);
  }
});

test('with the secret unset, nothing but the handshake passes', async () => {
  const others = [
    event(),
    { verification_token: 'secret_x', extra: 1 },
    { verification_token: '' },
    { verification_token: 1 },
    { other: 'secret_x' },
    ['secret_x'],
    'not json secret_x',
    '',
  ];
  for (const payload of others) {
    output.mock.resetCalls();
    const result = await send(payload, { env: unset });
    assert.equal(result.status, 401, JSON.stringify(payload));
    assert.deepEqual(logs(), [{ reason: 'notion-secret-missing', event: null }]);
    assertNothingDone(result.pending);
  }
});

test('missing, malformed and wrong signatures get 401, a resent handshake included', async () => {
  const body = JSON.stringify(event());
  const cases: [string, string | null][] = [
    [body, null],
    [body, 'sha256=xyz'],
    [body, sign(body).toUpperCase()],
    [body, sign(body).slice('sha256='.length)],
    [body, sign(body, 'secret_other')],
    [`${body} `, sign(body)],
    [JSON.stringify({ verification_token: 'secret_resent' }), null],
    ['', sign('')],
  ];
  for (const [payload, signature] of cases) {
    output.mock.resetCalls();
    const result = await send(payload, { signature });
    assert.equal(result.status, 401, String(signature));
    assert.deepEqual(logs(), [{ reason: 'notion-signature-invalid', event: null }]);
    assertNothingSensitiveLogged('secret_resent', 'block-1');
    assertNothingDone(result.pending);
  }
});

test('the signature covers the body exactly as sent', async () => {
  const pretty = JSON.stringify(event(), null, 2);
  assert.equal((await send(pretty, { signature: sign(JSON.stringify(event())) })).status, 401);
  sent = [];
  const result = await send(pretty);
  assert.deepEqual([result.status, result.pending.length], [200, 1]);
});

test('a signed body without the expected shape gets 400', async () => {
  const bodies = [
    'not json',
    [1, 2],
    event({ id: 1 }),
    event({ type: undefined }),
    event({ timestamp: 5 }),
    event({ entity: 'page' }),
  ];
  for (const payload of bodies) {
    output.mock.resetCalls();
    const result = await send(payload);
    assert.equal(result.status, 400, JSON.stringify(payload));
    assert.deepEqual(logs(), [{ reason: 'notion-body-invalid', event: null }]);
    assertNothingDone(result.pending);
  }
});

test('an accepted event with an unusable id or timestamp gets 400', async () => {
  const cases: [Record<string, unknown>, string | null][] = [
    [{ id: '' }, null],
    [{ id: 'a --> b' }, null],
    [{ id: 'a'.repeat(65) }, null],
    [{ timestamp: 'yesterday' }, 'evt-1'],
  ];
  for (const [over, id] of cases) {
    output.mock.resetCalls();
    const result = await send(event(over));
    assert.equal(result.status, 400, JSON.stringify(over));
    assert.deepEqual(logs(), [{ reason: 'notion-body-invalid', event: id }]);
    assertNothingDone(result.pending);
  }
});

test('events for other pages or types are ignored', async () => {
  const others = [
    event({ entity: { id: '11111111-2222-3333-4444-555555555555', type: 'page' } }),
    event({ entity: { id: PAGE, type: 'block' } }),
    event({ entity: { type: 'page' } }),
    event({ type: 'page.created' }),
  ];
  for (const payload of others) {
    output.mock.resetCalls();
    const result = await send(payload);
    assert.equal(result.status, 200, JSON.stringify(payload));
    assert.deepEqual(logs(), [{ reason: 'notion-ignored', event: 'evt-1' }]);
    assertNothingDone(result.pending);
  }
});

test('missing or malformed configuration drops the event with a log line', async () => {
  const broken: Env[] = [
    { ...env, NOTION_PAGE_ID: undefined },
    { ...env, GITHUB_APP_ID: undefined },
    { ...env, GITHUB_APP_PRIVATE_KEY: undefined },
    { ...env, PROPOSAL_ASSIGNEE: undefined },
    { ...env, PROPOSAL_REPOSITORY: undefined },
    { ...env, PROPOSAL_REPOSITORY: 'not-a-repository' },
  ];
  for (const incomplete of broken) {
    output.mock.resetCalls();
    const result = await send(event(), { env: incomplete });
    assert.equal(result.status, 200);
    assert.deepEqual(logs(), [{ reason: 'app-config-missing', event: 'evt-1' }]);
    assertNothingDone(result.pending);
  }
});

test('an accepted event is answered before GitHub is called, then filed with the installation token', async () => {
  const result = await send(event());
  assert.deepEqual([result.status, result.pending.length], [200, 1]);
  assert.ok(result.callsAtAnswer <= 1);
  const [issue] = gate.repo(E2E);
  assert.deepEqual([issue?.title, issue?.labels, issue?.assignees], ['Proposal updated', ['request'], ['taco3064']]);
  assert.ok(issue?.body.startsWith('<!-- nibfin-plus:notion-event evt-1 -->\n'));
  assert.ok(issue?.body.includes(`\`\`\`text\n${PAGE}\nblock-1\nblock-2\n\`\`\``));
  assert.equal(readState(issue?.body ?? '')?.latest, '2026-11-27T01:02:03.000Z');
  for (const call of sent.slice(2)) assert.equal(call.auth, `Bearer ${TOKEN}`);
  assert.deepEqual(logs(), [
    { reason: 'proposal-filed', event: 'evt-1', decision: 'created', issue: 1, filing: 'no open request with this title' },
  ]);
  assertNothingSensitiveLogged(result.body, result.signature as string);
});

test('a later property update comments on the request and patches its times', async () => {
  await send(event());
  output.mock.resetCalls();
  sent = [];
  const dashless = { id: PAGE.replace(/-/g, '').toUpperCase(), type: 'page' };
  await send(event({
    id: 'evt-2',
    type: 'page.properties_updated',
    timestamp: '2026-11-27T03:00:00Z',
    entity: dashless,
    data: undefined,
    attempt_number: undefined,
  }));
  const [issue] = gate.repo(E2E);
  assert.equal(issue?.comments.length, 1);
  assert.ok(issue?.comments[0]?.body.includes(`\`\`\`text\n${dashless.id}\n\`\`\``));
  assert.equal(readState(issue?.body ?? '')?.latest, '2026-11-27T03:00:00.000Z');
  assert.ok(sent.some((call) => call.method === 'PATCH' && call.path === `/repos/${E2E}/issues/1`));
  assert.equal(logs()[0]?.decision, 'commented');
});

test('the block ids are left out of an oversize event', async () => {
  const many = Array.from({ length: 2000 }, (_, i) => ({ id: `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000` }));
  for (const data of [{ updated_blocks: many }, { updated_blocks: [{ id: 'block-1' }], updated_properties: ['p'.repeat(60_000), 7] }]) {
    gate = new FakeGate();
    await send(event({ data }));
    assert.ok(gate.repo(E2E)[0]?.body.includes(`\`\`\`text\n${PAGE}\n\`\`\``));
  }
});

test('a token failure is logged and the event dropped', async () => {
  failing.add(ACCESS);
  const result = await send(event());
  assert.equal(result.status, 200);
  assert.equal(sent.length, 5);
  assert.equal(gate.reads.length, 0);
  assert.deepEqual(logs(), [{ reason: 'github-api-failed', event: 'evt-1', step: 'token', status: 502 }]);
  assertNothingSensitiveLogged(result.body);
});

test('a filing failure is logged after four attempts and the event dropped', async () => {
  failing.add(`/repos/${E2E}/issues`);
  const result = await send(event());
  assert.equal(result.status, 200);
  assert.equal(sent.filter((call) => call.path === `/repos/${E2E}/issues`).length, 4);
  const [line] = logs();
  assert.deepEqual([line?.reason, line?.decision, line?.issue], ['proposal-failed', 'failed', null]);
  assert.match(String(line?.filing), /^GitHub GET \/repos\/taco3064\/nibfin-e2e\/issues\?.* returned 502$/);
  assertNothingSensitiveLogged(result.body);
});

test('GET /notion returns 404', async () => {
  assert.equal((await send('', { method: 'GET', signature: null })).status, 404);
});
