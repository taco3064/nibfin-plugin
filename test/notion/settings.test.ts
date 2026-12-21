import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { NOTION_STATE_COOKIE } from '../../src/routes/notion-oauth.ts';
import { signState } from '../../src/session/cookie.ts';
import { CLIENT_SECRET, cookie, ORIGIN, send, USER_TOKEN } from '../settings/fake.ts';
import { NOTION_SECRET, OTHER_PAGE, PAGE, World, WS } from './fake.ts';

let world: World;
beforeEach(() => {
  world = new World();
});

const save = (over: Record<string, string> = {}) => send(world.env, '/settings/notion', {
  form: { installation: '1', repository: '10', authorization: `${WS}:bot-1`, page: PAGE, ...over },
});
const remove = (over: Record<string, string> = {}) =>
  send(world.env, '/settings/notion/delete', { form: { installation: '1', repository: '10', ...over } });
const revoke = (over: Record<string, string> = {}) =>
  send(world.env, '/settings/notion/revoke', { form: { installation: '1', workspace: WS, bot: 'bot-1', ...over } });
const page = async () => (await send(world.env, '/settings?installation=1')).text();

const stored = (repository = 10) =>
  (world.objects.storage(1).data.get(`repo:${repository}`) as { sections: { notion?: { pageId: string; setBy: { id: number } } } } | undefined)?.sections.notion;
const entry = (pageId = PAGE, repository = 10) => `page:${pageId}:1:${repository}`;
const noSecrets = (text: string) => {
  for (const secret of ['access-alice', 'access-bob', 'refresh-alice', NOTION_SECRET]) assert.ok(!text.includes(secret), secret);
};
const subrequests = async (work: () => Promise<Response>) => {
  const before = world.subrequests();
  const answer = await work();
  return { answer, count: world.subrequests() - before };
};

test('connecting goes to Notion and stores the connection under the user and installation', async () => {
  const connect = await send(world.env, '/notion/connect?installation=1');
  assert.equal(connect.status, 303);
  const location = new URL(connect.headers.get('Location') ?? '');
  assert.equal(location.origin + location.pathname, 'https://api.notion.com/v1/oauth/authorize');
  assert.equal(location.searchParams.get('redirect_uri'), `${ORIGIN}/notion/oauth/callback`);
  assert.deepEqual([location.searchParams.get('owner'), location.searchParams.get('response_type')], ['user', 'code']);
  const held = connect.headers.get('Set-Cookie') ?? '';
  assert.match(held, /^__Host-plus-notion-state=.*; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);

  const cookies = `${await cookie()}; ${held.split(';')[0]}`;
  const callback = (state: string) =>
    send(world.env, `/notion/oauth/callback?code=c&state=${state}`, { cookie: cookies });
  assert.equal((await callback('other')).status, 400);
  const { answer, count } = await subrequests(() => callback(location.searchParams.get('state') as string));
  assert.deepEqual([answer.status, answer.headers.get('Location')], [303, '/settings?installation=1']);
  assert.match(answer.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
  assert.ok(count <= 34);
  assert.deepEqual(world.objects.keys(1), [`notion-auth:${WS}:bot-1:5`]);
  noSecrets(world.lines());
  const text = await page();
  noSecrets(text);
  assert.match(text, /Team &lt;wiki&gt;<\/span><span [^>]*>, connected by alice</);
});

test('connecting needs configuration, a session and admin of a repository', async () => {
  for (const path of ['/notion/connect?installation=1', '/notion/oauth/callback?code=c']) {
    for (const missing of ['NOTION_CLIENT_ID', 'NOTION_CLIENT_SECRET', 'INSTALLATIONS', 'GITHUB_APP_CLIENT_ID']) {
      assert.equal((await send({ ...world.env, [missing]: undefined }, path)).status, 503);
    }
    assert.equal((await send(world.env, path, { cookie: '' })).status, 403);
  }
  assert.equal((await send(world.env, '/notion/connect?installation=x')).status, 404);
  assert.equal((await send(world.env, '/notion/connect')).status, 404);
  assert.equal((await send(world.env, '/notion/connect?installation=9')).status, 404);
  world.github.add(3, 'gamma', [30, 'one', false]);
  assert.equal((await send(world.env, '/notion/connect?installation=3')).status, 403);
  for (const route of ['GET /user/installations', 'GET /user/installations/1/repositories']) {
    world.github.answers.set(route, () => Response.json({}, { status: 500 }));
    assert.equal((await send(world.env, '/notion/connect?installation=1')).status, 502);
    world.github.answers.clear();
  }
});

test('the callback refuses a wrong state, a lost permission and a failed exchange', async () => {
  const held = await signState(CLIENT_SECRET, '1_abc', Date.now() + 60_000);
  const callback = async (state = 'abc', value = held) => send(world.env, `/notion/oauth/callback?state=${state}&code=c`, {
    cookie: `${await cookie()}; ${NOTION_STATE_COOKIE}=${value}`,
  });
  assert.equal((await callback('abd')).status, 400);
  assert.equal((await callback('abc', 'forged')).status, 400);
  assert.equal((await send(world.env, '/notion/oauth/callback')).status, 400);

  world.answers.set('POST /v1/oauth/token', () => Response.json({}, { status: 400 }));
  assert.equal((await callback()).status, 502);
  world.answers.clear();
  world.objects.failing.add('1 put-notion-auth');
  assert.equal((await callback()).status, 502);
  world.objects.failing.clear();
  world.github.installations = [];
  const refused = await callback();
  assert.equal(refused.status, 404);
  assert.match(refused.headers.get('Set-Cookie') ?? '', /Max-Age=0/);
  assert.deepEqual(world.objects.keys(1), []);
});

test('an admin maps a page with their own connection, and the page shows it', async () => {
  await world.connect(1);
  await world.connect(1, { accessToken: 'access-bob', workspaceName: 'Bobs', authorizedBy: { id: 6, login: 'bob' } });
  const { answer, count } = await subrequests(() => save({ page: `https://notion.so/Spec-${PAGE}` }));
  assert.equal(answer.status, 303);
  assert.ok(count <= 43);
  assert.equal(stored()?.pageId, PAGE);
  assert.deepEqual(world.entries(), [entry()]);

  const text = await page();
  noSecrets(text);
  assert.match(text, new RegExp(`<code>${PAGE}</code> of Team</p><p [^>]*>Set by alice on 2\\d{3}-`));
  assert.equal(text.split('action="/settings/notion/revoke"').length, 2);
  assert.ok(!text.includes('<option value="notion">') && /Bobs<\/span><span [^>]*>, connected by bob</.test(text));
  assert.ok(!text.includes('>Bobs</option>') && text.includes('>Team</option>'));
  assert.match(text, /Connect your Notion|Connect Notion/);

  // Replacing the page drops the old entry.
  assert.equal((await save({ page: OTHER_PAGE })).status, 303);
  assert.deepEqual(world.entries(), [entry(OTHER_PAGE)]);
  assert.equal((await save({ page: OTHER_PAGE })).status, 303);
  assert.deepEqual(world.entries(), [entry(OTHER_PAGE)]);
});

test('the page shows that nothing is mapped, and a mapping whose connection is gone by its workspace id', async () => {
  const bare = await page();
  assert.match(bare, /Spec sync \/ Notion<\/span><span data-slot="badge"[^>]*>Not set</);
  assert.match(bare, /Connect your Notion to map a page\./);
  world.objects.storage(1).data.set('repo:10', { fullName: 'Acme/one', sections: { notion: { pageId: PAGE, workspaceId: WS, setBy: { login: 'bob' } } } });
  assert.match(await page(), new RegExp(`of ${WS}</p><p [^>]*>Set by bob on unknown`));
  world.objects.failing.add('1 list-notion-auths');
  assert.equal((await send(world.env, '/settings?installation=1')).status, 500);
});

test('a save is refused, with no section written, without the right to it', async () => {
  await world.connect(1, { accessToken: 'access-bob', authorizedBy: { id: 6, login: 'bob' } });
  const other = await save();
  assert.equal(other.status, 403);
  assert.match(await other.text(), /your own Notion connection/);
  await world.connect(1);
  assert.equal((await save({ repository: '12' })).status, 403);
  assert.equal((await save({ installation: '9' })).status, 403);
  const incomplete: Record<string, string>[] = [{ repository: '' }, { installation: '' }, { page: 'x' }, { authorization: 'x' }, { authorization: '' }];
  for (const over of incomplete) {
    assert.equal((await save(over)).status, 400, JSON.stringify(over));
  }
  for (const [status, expected, reason] of [[404, 409, /not shared/], [403, 409, /not shared/], [500, 502, /could not be reached/]] as const) {
    world.answers.set(`GET /v1/blocks/${PAGE}/children`, () => new Response('', { status }));
    const answer = await save();
    assert.equal(answer.status, expected);
    assert.match(await answer.text(), reason);
  }
  assert.equal(stored(), undefined);
  assert.deepEqual(world.entries(), []);
});

test('a change needs a session, the Worker\'s own origin and the bindings', async () => {
  for (const path of ['/settings/notion', '/settings/notion/delete', '/settings/notion/revoke']) {
    for (const options of [{ origin: null }, { origin: 'https://evil.example' }, { cookie: '' }]) {
      assert.equal((await send(world.env, path, { form: { installation: '1' }, ...options })).status, 403);
    }
    assert.equal((await send({ ...world.env, NOTION_WORKSPACES: undefined }, path, { form: {} })).status, 503);
    assert.equal((await send({ ...world.env, INSTALLATIONS: undefined }, path, { form: {} })).status, 503);
  }
  assert.equal(world.calls.length, 0);
  for (const route of ['GET /user/installations', 'GET /user/installations/1/repositories']) {
    world.github.answers.set(route, () => Response.json({}, { status: 500 }));
    assert.equal((await remove()).status, 502);
    world.github.answers.clear();
  }
  world.github.answers.set('GET /user/installations', () => Response.json({}, { status: 500 }));
  assert.equal((await revoke()).status, 502);
});

test('a failing object during a change is reported', async () => {
  await world.connect(1);
  for (const command of ['1 get-notion-auth', '1 put-notion-section']) {
    world.objects.failing = new Set([command]);
    assert.equal((await save()).status, 500);
  }
  world.objects.failing = new Set(['1 delete-notion-section']);
  assert.equal((await remove()).status, 500);
  world.objects.failing = new Set(['1 plan-notion-revoke']);
  assert.equal((await revoke()).status, 500);
});

test('a save whose refresh is refused removes the connection', async () => {
  await world.connect(1);
  await world.map(1, 11, 'Acme/two', { pageId: OTHER_PAGE });
  world.tokens.clear();
  world.answers.set('POST /v1/oauth/token', () => new Response('', { status: 400 }));
  const { answer, count } = await subrequests(() => save());
  assert.equal(answer.status, 409);
  assert.match(await answer.text(), /connect again/);
  assert.ok(count <= 43);
  assert.deepEqual(world.objects.keys(1), ['repo:11']);
  assert.deepEqual(world.entries(), []);
});

test('a save refreshes an expired token, and needs the client for it', async () => {
  await world.connect(1);
  world.tokens.delete('access-alice');
  const { answer, count } = await subrequests(() => save());
  assert.equal(answer.status, 303);
  assert.ok(count <= 43);
  world.tokens.clear();
  assert.equal((await send({ ...world.env, NOTION_CLIENT_ID: undefined }, '/settings/notion', {
    form: { installation: '1', repository: '10', authorization: `${WS}:bot-1`, page: PAGE },
  })).status, 502);
});

test('any admin deletes a repository\'s mapping, and the connection stays', async () => {
  await world.connect(1, { accessToken: 'access-bob', authorizedBy: { id: 6, login: 'bob' } });
  await world.map(1, 10, 'Acme/one', { setBy: { id: 6, login: 'bob' } });
  await world.map(1, 11, 'Acme/two', { setBy: { id: 6, login: 'bob' } });
  assert.equal((await remove({ repository: '12' })).status, 403);
  const { answer, count } = await subrequests(() => remove());
  assert.equal(answer.status, 303);
  assert.ok(count <= 36);
  assert.deepEqual(world.entries(), [entry(PAGE, 11)]);
  assert.equal(stored(), undefined);
  assert.equal(stored(11)?.setBy.id, 6);
  assert.equal(world.objects.keys(1).filter((key) => key.startsWith('notion-auth:')).length, 1);
  assert.ok(!world.calls.some(({ hostname }) => hostname === 'notion.com' || hostname.endsWith('.notion.com')));
  assert.equal((await remove()).status, 303);
});

test('only its owner revokes a connection, and with it the mappings that use it', async () => {
  await world.connect(1);
  await world.connect(1, { accessToken: 'access-bob', authorizedBy: { id: 6, login: 'bob' } });
  await world.map(1, 10, 'Acme/one');
  await world.map(1, 11, 'Acme/two', { setBy: { id: 6, login: 'bob' } });

  // Another admin has no such connection of their own, whether or not it has mappings.
  const other = await send(world.env, '/settings/notion/revoke', {
    form: { installation: '1', workspace: WS, bot: 'bot-1' },
    cookie: await cookie({ userId: 7, login: 'carol' }),
  });
  assert.equal(other.status, 404);
  assert.ok(!world.calls.some((call) => call.call.includes('revoke')));
  assert.equal(world.entries().length, 2);

  const { answer, count } = await subrequests(() => revoke());
  assert.equal(answer.status, 303);
  assert.ok(count <= 38);
  assert.deepEqual(world.calls.filter((call) => call.call.endsWith('/revoke')).map((call) => call.body), [JSON.stringify({ token: 'access-alice' })]);
  assert.equal(stored(), undefined);
  assert.equal(stored(11)?.setBy.id, 6);
  assert.deepEqual(world.entries(), [entry(PAGE, 11)]);
  assert.ok(!world.objects.keys(1).includes(`notion-auth:${WS}:bot-1:5`));
  noSecrets(world.lines());
});

test('a revoke Notion does not take still deletes, and says so', async () => {
  for (const env of [{}, { NOTION_CLIENT_ID: undefined }]) {
    await world.connect(1);
    world.answers.set('POST /v1/oauth/revoke', () => new Response('', { status: 500 }));
    const answer = await send({ ...world.env, ...env }, '/settings/notion/revoke', {
      form: { installation: '1', workspace: WS, bot: 'bot-1' },
    });
    assert.equal(answer.status, 200);
    assert.match(await answer.text(), /Also remove the connection in Notion/);
    assert.deepEqual(world.objects.keys(1), []);
  }
  assert.equal((await revoke({ installation: '9' })).status, 403);
  assert.equal((await revoke({ workspace: ':' })).status, 400);
  assert.equal((await revoke({ bot: '' })).status, 400);
});

test('the user token reaches only GitHub', async () => {
  await world.connect(1);
  await save();
  for (const call of world.calls) assert.equal(call.auth.includes(USER_TOKEN), call.hostname === 'api.github.com');
});

test('a long repository list is read until an admin repository is found, and fields may be absent', async () => {
  world.github.add(3, 'big', ...Array.from({ length: 150 }, (_, at): [number, string, boolean] => [at + 100, `r${at}`, at === 0]));
  assert.equal((await send(world.env, '/notion/connect?installation=3')).status, 303);
  const held = await signState(CLIENT_SECRET, '1_abc', Date.now() + 60_000);
  const answer = await send(world.env, '/notion/oauth/callback?state=abc', {
    cookie: `${await cookie()}; ${NOTION_STATE_COOKIE}=${held}`,
  });
  assert.equal(answer.status, 303);
  const bare: Record<string, string>[] = [{}, { page: PAGE }];
  for (const form of bare) {
    assert.equal((await send(world.env, '/settings/notion', { form: { installation: '1', repository: '10', ...form } })).status, 400);
  }
});
