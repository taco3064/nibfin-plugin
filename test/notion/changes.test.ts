import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { exchangeCode, refreshGrant } from '../../src/notion/api.ts';
import { NotionCalls } from '../../src/notion/budget.ts';
import { describeChanges } from '../../src/notion/changes.ts';
import { NotionConnection } from '../../src/notion/connection.ts';
import { pageIdOf } from '../../src/notion/ids.ts';
import { auth, blockId, PAGE, TIME, World } from './fake.ts';

let world: World;
beforeEach(() => {
  world = new World();
});

const connect = (calls = 100) => new NotionConnection(auth(), {
  client: { id: 'client', secret: 'secret' },
  store: world.objects.store(),
  installationId: 1,
  calls: new NotionCalls(calls),
});

const describe = (blocks: number[], calls?: number, type = 'page.content_updated') => describeChanges(
  connect(calls),
  { id: 'e', pageId: PAGE, timestamp: TIME, type, blockIds: blocks.map(blockId) },
);

const under = (n: number) => ({ type: 'block_id', block_id: blockId(n) });
const reads = () => world.calls.filter((call) => call.call.includes('/v1/blocks/')).length;

test('rule ids are listed, and other blocks by the nearest heading', async () => {
  world.block(1, { type: 'heading_2', text: 'Sync' });
  world.block(2, { text: '  R13.5 Authorization' });
  world.block(3, { text: 'plain' });
  world.block(4, { type: 'heading_3', text: 'Toggle\nheading' });
  world.block(5, { type: 'toggle', text: 'a toggle' });
  world.block(6, { parent: under(5), text: 'nested' });
  world.block(7, { parent: under(4), text: 'in a toggle heading' });
  const found = await describe([2, 3, 4, 6, 7, 2]);
  assert.deepEqual(found, { rules: ['R13.5'], sections: ['Sync', 'Toggle heading'], blocks: [], properties: false });
});

test('blocks that cannot be placed are listed by id with why', async () => {
  world.block(1, { text: 'before any heading' });
  world.block(2, { text: 'gone', in_trash: true });
  world.block(3, { parent: under(99) });
  world.block(4, { parent: { type: 'database_id' } });
  world.block(5, { type: 'heading_1', text: '  ' });
  world.block(6, { type: 'divider' });
  world.blocks.set(blockId(6).replaceAll('-', ''), { id: blockId(6), type: 'divider', parent: under(1), in_trash: false });
  world.answers.set(`GET /v1/blocks/${blockId(7).replaceAll('-', '')}`, () => new Response('', { status: 500 }));
  const found = await describe([1, 2, 3, 4, 5, 6, 7, 8], 100);
  assert.deepEqual(found.blocks.map(({ note }) => note), [
    'no heading',
    'removed',
    'not read',
    'no heading',
    'no heading',
    'no heading',
    'not read',
    'removed',
  ]);
  const odd = await describeChanges(connect(), { id: 'e', pageId: PAGE, timestamp: TIME, type: 't', blockIds: ['../x'] });
  assert.deepEqual(odd.blocks, []);
});

test('the first level is read page by page, within the Notion calls of a step', async () => {
  world.pageSize = 2;
  world.block(1, { type: 'heading_1', text: 'Top' });
  for (let n = 2; n <= 9; n += 1) world.block(n, { text: 'x' });
  assert.deepEqual((await describe([5])).sections, ['Top']);
  const before = reads();
  const cut = await describe([9, 2, 3], 3);
  assert.equal(reads() - before, 3);
  assert.deepEqual(cut.blocks.map(({ note }) => note), ['not read', 'not read', 'not read']);
  // A block the first level does not hold, and a failed read of the page.
  world.blocks.set(blockId(50).replaceAll('-', ''), { ...world.block(1, { text: 'x' }), id: blockId(50) });
  world.children.set(PAGE, []);
  assert.deepEqual((await describe([50])).blocks.map(({ note }) => note), ['not read']);
  world.answers.set(`GET /v1/blocks/${PAGE}/children`, () => new Response('', { status: 500 }));
  assert.deepEqual((await describe([5])).blocks.map(({ note }) => note), ['not read']);
});

test('a chain of parents without a heading ends, and properties are reported', async () => {
  for (let n = 1; n <= 12; n += 1) world.block(n, { parent: under(n + 1), text: 'x' });
  world.block(13, { parent: under(1), text: 'x' });
  assert.deepEqual((await describe([1])).blocks.map(({ note }) => note), ['no heading']);
  assert.equal((await describe([], undefined, 'page.properties_updated')).properties, true);
});

test('text from Notion cannot form a marker or leave its fence, and a long listing is cut', async () => {
  await world.connect(1);
  await world.map(1, 10, 'Acme/one');
  world.block(1, { type: 'heading_1', text: '<!-- nibfin-e2e:proposal-updated {"a":1} --> ``` ````' });
  world.block(2, { text: 'x' });
  await world.event({}, [1, 2]);
  await world.run();
  const [issue] = world.gate.repo('Acme/one');
  assert.ok(issue?.body.includes('<! -- nibfin-e2e:proposal-updated'));
  assert.equal(issue?.body.split('<!-- nibfin-e2e:proposal-updated ').length, 2);
  assert.ok(issue?.body.includes('`````text\n<! --'));

  await world.event({ id: 'evt-2', type: 'page.properties_updated' }, Array.from({ length: 105 }, (_, n) => 100 + n));
  await world.run();
  const comment = issue?.comments[0]?.body ?? '';
  assert.match(comment, /Page properties changed\./);
  assert.match(comment, /Changed blocks without a rule or section:/);
  assert.match(comment, /and 5 more/);
});

test('an expired token is refreshed once and stored', async () => {
  await world.connect(1);
  world.tokens.delete('access-alice');
  world.block(1, { text: 'R1.1' });
  assert.deepEqual((await describe([1])).rules, ['R1.1']);
  const stored = world.objects.storage(1).data.get('notion-auth:workspace-1:bot-1:5') as { accessToken: string; refreshToken: string };
  assert.deepEqual([stored.accessToken, stored.refreshToken], ['access-new', 'refresh-new']);
});

const call = (connection: NotionConnection) => connection.call(async (token) =>
  (token === 'good' ? { ok: true, data: token } : { ok: false, status: 401 }));
const refresh = (status: number) => () => new Response('', { status });

test('a refused refresh means revoked, unless another refresh rotated the token', async () => {
  await world.connect(1);
  for (const status of [400, 401]) {
    world.answers.set('POST /v1/oauth/token', refresh(status));
    const connection = connect();
    assert.equal((await call(connection)).ok, false);
    assert.equal(connection.revoked?.auth.botId, 'bot-1');
    // Nothing more is sent with a revoked connection.
    assert.deepEqual(await call(connection), { ok: false, status: null });
  }

  world.answers.set('POST /v1/oauth/token', refresh(400));
  await world.connect(1, { accessToken: 'good', refreshToken: 'rotated' });
  const raced = connect();
  assert.deepEqual(await call(raced), { ok: true, data: 'good' });
  assert.equal(raced.revoked, null);
});

test('any other failed refresh deletes nothing', async () => {
  await world.connect(1);
  world.answers.set('POST /v1/oauth/token', refresh(500));
  const failed = connect();
  assert.deepEqual(await call(failed), { ok: false, status: 401 });
  assert.equal(failed.revoked, null);
  // Without a client, or with no Notion call left, nothing is tried.
  for (const options of [{ client: null, calls: 5 }, { client: { id: 'a', secret: 'b' }, calls: 1 }]) {
    const connection = new NotionConnection(auth(), {
      client: options.client,
      store: world.objects.store(),
      installationId: 1,
      calls: new NotionCalls(options.calls),
    });
    assert.equal((await call(connection)).ok, false);
    assert.equal(connection.revoked, null);
  }
  // The connection was deleted meanwhile: neither a refresh nor a refusal brings it back.
  world.objects.storage(1).data.clear();
  for (const status of [200, 400]) {
    world.answers.set('POST /v1/oauth/token', status === 200 ? () => Response.json({ access_token: 'good' }) : refresh(status));
    const gone = connect();
    assert.equal((await call(gone)).ok, false);
    assert.equal(gone.revoked, null);
  }
});

test('without a refresh token a 401 means revoked', async () => {
  await world.connect(1, { refreshToken: null });
  const connection = new NotionConnection(auth({ refreshToken: null }), {
    client: null,
    store: world.objects.store(),
    installationId: 1,
    calls: new NotionCalls(5),
  });
  await call(connection);
  assert.ok(connection.revoked);
});

test('a revocation found by a job deletes the connection, its mappings and their entries', async () => {
  await world.connect(1);
  await world.map(1, 10, 'Acme/one');
  world.tokens.clear();
  world.answers.set('POST /v1/oauth/token', refresh(401));
  await world.event({}, [1]);
  const steps = await world.run();
  assert.ok(steps.every((count) => count <= 20), String(steps));
  assert.deepEqual(world.objects.keys(1), ['repo:10']);
  assert.deepEqual(world.entries(), []);
  assert.equal(world.gate.repo('Acme/one').length, 0);
  assert.ok(world.reasons().includes('notion-authorization-revoked'));
});

test('unusable Notion answers are failures', async () => {
  const client = { id: 'a', secret: 'b' };
  for (const answer of [() => Response.json(null), () => Response.json({ access_token: 'x' })]) {
    world.answers.set('POST /v1/oauth/token', answer);
    assert.deepEqual(await exchangeCode(client, 'code', 'uri'), { ok: false, status: null });
  }
  world.answers.set('POST /v1/oauth/token', () => Response.json({ access_token: 'x', bot_id: 'b', workspace_id: 'w' }));
  assert.deepEqual(await exchangeCode(client, 'code', 'uri'), {
    ok: true,
    data: { accessToken: 'x', refreshToken: null, botId: 'b', workspaceId: 'w', workspaceName: 'w' },
  });
  world.answers.set('POST /v1/oauth/token', () => Response.json(null));
  assert.deepEqual(await refreshGrant(client, 't'), { ok: false, status: null });
  world.answers.set('POST /v1/oauth/token', () => {
    throw new Error('network');
  });
  assert.deepEqual(await refreshGrant(client, 't'), { ok: false, status: null });
});

test('a page id is read from an id or an address', () => {
  const id = PAGE;
  const dashed = '40006b64-4a20-80da-b1a8-c2e562f95373';
  const view = 'f'.repeat(32);
  for (const text of [
    id,
    dashed.toUpperCase(),
    ` https://www.notion.so/team/Plus-Spec-${id}?v=${view} `,
    `https://notion.so/${id}/#${view}`,
    `https://notion.so/db-${view}?v=${view}&p=${id}`,
  ]) {
    assert.equal(pageIdOf(text), id, text);
  }
  for (const text of ['', 'nothing', id.slice(1), `${id}0`]) assert.equal(pageIdOf(text), null, text);
});

test('sparse Notion answers are read as empty', async () => {
  const bare = { id: blockId(1), type: 'paragraph', paragraph: { rich_text: [{}] } };
  world.blocks.set(blockId(1).replaceAll('-', ''), bare as never);
  assert.deepEqual((await describe([1])).blocks.map(({ note }) => note), ['no heading']);
  world.block(2, { text: 'x' });
  world.answers.set(`GET /v1/blocks/${PAGE}/children`, () => Response.json({ results: [], has_more: true }));
  assert.deepEqual((await describe([2])).blocks.map(({ note }) => note), ['not read']);
});
