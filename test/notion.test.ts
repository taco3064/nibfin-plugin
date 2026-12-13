/* What the public connection's webhook accepts: Notion's handshake, the signature and the body. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';

import type { Env } from '../src/index.ts';
import worker from '../src/index.ts';
import { EVENTS_SECRET, PAGE, TIME, World, WS } from './notion/fake.ts';

let world: World;
beforeEach(() => {
  world = new World();
});

const sign = (body: string, key = EVENTS_SECRET) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

function event(over: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    timestamp: TIME,
    type: 'page.content_updated',
    attempt_number: 1,
    workspace_id: WS,
    entity: { id: PAGE, type: 'page' },
    data: { updated_blocks: [{ id: 'block-1', type: 'block' }, { id: 7 }, null, { id: 'block-2' }] },
    ...over,
  };
}

type Options = { env?: Env; signature?: string | null; method?: string; path?: string };

/** Sends a webhook, validly signed unless told otherwise. */
async function send(payload: unknown, options: Options = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const signature = options.signature === undefined ? sign(body) : options.signature;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (signature !== null) headers.set('X-Notion-Signature', signature);
  const method = options.method ?? 'POST';
  const response = await worker.fetch(
    new Request(`https://plus.example${options.path ?? '/notion/events'}`, { method, headers, body: method === 'GET' ? undefined : body }),
    options.env ?? world.env,
    { waitUntil: () => {} },
  );
  return { status: response.status, text: await response.text() };
}

const logs = (): Record<string, unknown>[] => world.output.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));

/** The block ids of the events the workspace object recorded. */
const recorded = () => [...world.workspaces.storage(WS).data]
  .filter(([key]) => key.startsWith('pending:'))
  .map(([, pending]) => (pending as { event: { blockIds: string[] } }).event.blockIds);

function assertNothingSensitiveLogged(...extra: string[]): void {
  for (const secret of [EVENTS_SECRET, 'sha256=', ...extra]) assert.ok(!world.lines().includes(secret), `logged: ${secret}`);
}

function assertNothingDone(): void {
  assert.equal(world.calls.length, 0);
  assert.equal(world.workspaces.commands.length, 0);
}

const unset = (secret?: string): Env => ({ ...world.env, NOTION_EVENTS_VERIFICATION_TOKEN: secret });

test('handshake: with the secret unset or empty, the verification token is logged and answered 200', async () => {
  for (const secret of [undefined, '']) {
    world.output.mock.resetCalls();
    const result = await send({ verification_token: 'secret_from_notion' }, { env: unset(secret), signature: null });
    assert.deepEqual([result.status, result.text], [200, '']);
    assert.deepEqual(logs(), [{ reason: 'notion-verification-token', verification_token: 'secret_from_notion' }]);
    assertNothingDone();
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
    world.output.mock.resetCalls();
    const result = await send(payload, { env: unset() });
    assert.equal(result.status, 401, JSON.stringify(payload));
    assert.deepEqual(logs(), [{ reason: 'notion-secret-missing', event: null }]);
    assertNothingDone();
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
    world.output.mock.resetCalls();
    const result = await send(payload, { signature });
    assert.equal(result.status, 401, String(signature));
    assert.deepEqual(logs(), [{ reason: 'notion-signature-invalid', event: null }]);
    assertNothingSensitiveLogged('secret_resent', 'block-1');
    assertNothingDone();
  }
});

test('the signature covers the body exactly as sent', async () => {
  const pretty = JSON.stringify(event(), null, 2);
  assert.equal((await send(pretty, { signature: sign(JSON.stringify(event())) })).status, 401);
  assert.equal((await send(pretty)).status, 200);
  assert.deepEqual(recorded(), [['block-1', 'block-2']]);
});

test('an event without data or an attempt number is recorded without block ids', async () => {
  assert.equal((await send(event({ data: undefined, attempt_number: undefined }))).status, 200);
  assert.deepEqual(recorded(), [[]]);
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
    world.output.mock.resetCalls();
    const result = await send(payload);
    assert.equal(result.status, 400, JSON.stringify(payload));
    assert.deepEqual(logs(), [{ reason: 'notion-body-invalid', event: null }]);
    assertNothingDone();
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
    world.output.mock.resetCalls();
    const result = await send(event(over));
    assert.equal(result.status, 400, JSON.stringify(over));
    assert.deepEqual(logs(), [{ reason: 'notion-body-invalid', event: id }]);
    assertNothingDone();
  }
});

test('the block ids are left out of an oversize event', async () => {
  const many = Array.from({ length: 2000 }, (_, i) => ({ id: `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000` }));
  const oversize = [{ updated_blocks: many }, { updated_blocks: [{ id: 'block-1' }], updated_properties: ['p'.repeat(60_000), 7] }];
  for (const [at, data] of oversize.entries()) {
    assert.equal((await send(event({ id: `evt-${at}`, data }))).status, 200);
  }
  assert.deepEqual(recorded(), [[], []]);
});

test('GET /notion/events and the removed POST /notion return 404', async () => {
  assert.equal((await send('', { method: 'GET', signature: null })).status, 404);
  assert.equal((await send(event(), { path: '/notion' })).status, 404);
  assertNothingDone();
});
