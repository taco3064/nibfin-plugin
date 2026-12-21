/* Connecting through the Sentry public integration: the redirects, the project choice and removal. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import type { Env } from '../../src/index.ts';
import { readCookie, signState, openState } from '../../src/session/cookie.ts';
import { putSection } from '../../src/settings/store.ts';
import { CLIENT_SECRET, cookie, environment, FakeGitHub, MemoryIndex, MemoryObjects, ORIGIN, send } from './fake.ts';
import { APP, connect, grant, later, OTHER_UUID, UUID } from './sentry-testing.ts';

const AUTHORIZE = `POST /api/0/sentry-app-installations/${UUID}/authorizations/`;
const FINISH = `PUT /api/0/sentry-app-installations/${UUID}/`;
const PROJECTS = 'GET /api/0/organizations/acme/projects/';
const PROJECT = 'GET /api/0/projects/acme/web/';
const TOKENS = 'POST /app/installations/1/access_tokens';
const STATE_COOKIE = '__Host-plus-sentry-state';

let github: FakeGitHub;
let objects: MemoryObjects;
let index: MemoryIndex;
let env: Env;
let output: Mock<typeof console.log>;

const project = (over: Record<string, unknown> = {}) => () => Response.json({
  id: '42',
  slug: 'web',
  organization: { slug: 'acme', links: { regionUrl: 'https://de.sentry.io' } },
  ...over,
});
const status = (code: number) => () => Response.json({ detail: 'secret detail' }, { status: code });
/** Answers in turn, the last one from then on. */
const inTurn = (...answers: (() => Response)[]) => () => (answers.length > 1 ? answers.shift() as () => Response : answers[0] as () => Response)();

beforeEach(() => {
  mock.restoreAll();
  output = mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'readonly', false], [12, 'two']);
  github.answers.set(AUTHORIZE, grant('first-token'));
  github.answers.set(FINISH, () => Response.json({ organization: { slug: 'acme' } }));
  github.answers.set(PROJECTS, () => Response.json([{ slug: 'web' }, { slug: 'api' }, { slug: 'Not A Slug' }, 1]));
  github.answers.set(PROJECT, project());
  objects = new MemoryObjects();
  objects.env = APP;
  index = new MemoryIndex();
  env = environment(objects, { ...APP, SENTRY_INSTALLATIONS: index });
});

const logged = () => output.mock.calls.map((call) => String(call.arguments[0])).join('\n');
const calls = (route: string) => github.calls.filter((call) => call.route === route);

/** Starts a connection of repository 10 and returns the state and its cookie. */
async function start(): Promise<{ state: string; cookies: string }> {
  const answer = await send(env, '/sentry/connect?installation=1&repository=10');
  assert.equal(answer.status, 303);
  const state = new URL(answer.headers.get('Location') as string).searchParams.get('state') as string;
  const held = (answer.headers.get('Set-Cookie') as string).split(';')[0] as string;
  return { state, cookies: `${await cookie()}; ${held}` };
}

const callbackPath = (state: string, over: Record<string, string> = {}) =>
  `/sentry/callback?${new URLSearchParams({ code: 'the-code', installationId: UUID, orgSlug: 'acme', state, ...over })}`;

const callback = async (over: Record<string, string> = {}) => {
  const { state, cookies } = await start();
  return send(env, callbackPath(state, over), { cookie: cookies });
};

test('the connect button leads to Sentry with a state bound to the user and repository', async () => {
  const answer = await send(env, '/sentry/connect?installation=1&repository=10');
  const location = new URL(answer.headers.get('Location') as string);
  assert.equal(`${location.origin}${location.pathname}`, 'https://sentry.io/sentry-apps/nibfin-plus/external-install/');
  const set = answer.headers.get('Set-Cookie') as string;
  assert.match(set, /^__Host-plus-sentry-state=.*Max-Age=1800; Path=\/; HttpOnly; Secure; SameSite=Lax/);
  const held = await openState(CLIENT_SECRET, readCookie(new Request(ORIGIN, { headers: { Cookie: set } }), STATE_COOKIE));
  assert.equal(held, `5_1_10_${location.searchParams.get('state')}`);
});

test('the callback stores the token for the organization Sentry names and asks for a project', async () => {
  const answer = await callback();
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get('Location'), `/settings/sentry/project?installation=1&repository=10&connection=${UUID}`);
  assert.match(answer.headers.get('Set-Cookie') as string, /sentry-state=; Max-Age=0/);
  assert.equal(index.entry(UUID), 1);
  const stored = objects.storage(1).data.get(`sentry-auth:${UUID}`) as Record<string, unknown>;
  assert.equal(stored.token, 'first-token');
  assert.equal(stored.organization, 'acme');
  assert.deepEqual(stored.connectedBy, { id: 5, login: 'alice' });
  assert.deepEqual(JSON.parse(calls(AUTHORIZE)[0]?.body as string), {
    grant_type: 'authorization_code',
    code: 'the-code',
    client_id: APP.SENTRY_INTEGRATION_CLIENT_ID,
    client_secret: APP.SENTRY_INTEGRATION_CLIENT_SECRET,
  });
  assert.equal(calls(FINISH)[0]?.auth, 'Bearer first-token');
  assert.deepEqual(JSON.parse(calls(FINISH)[0]?.body as string), { status: 'installed' });
  for (const secret of ['first-token', 'the-code', APP.SENTRY_INTEGRATION_CLIENT_SECRET]) assert.ok(!logged().includes(secret));
});

test('a missing, wrong or foreign state stores nothing', async () => {
  const { state, cookies } = await start();
  const bob = `${await cookie({ userId: 6, login: 'bob' })}; ${cookies.split('; ')[1]}`;
  const expired = await signState(CLIENT_SECRET, `5_1_10_${state}`, Date.now() - 1);
  const attempts: [string, string][] = [
    [callbackPath(state), await cookie()],
    [callbackPath('other'), cookies],
    [callbackPath(state), bob],
    [callbackPath(state), `${await cookie()}; ${STATE_COOKIE}=${expired}`],
    [callbackPath(state, { installationId: '../x' }), cookies],
    [callbackPath(state, { orgSlug: 'Not A Slug' }), cookies],
    [callbackPath(state, { code: '' }), cookies],
  ];
  for (const [path, held] of attempts) {
    const answer = await send(env, path, { cookie: held });
    assert.equal(answer.status, 400, path);
    assert.match(await answer.text(), /uninstall Nibfin Plus/);
  }
  assert.equal(calls(AUTHORIZE).length, 0);
  assert.deepEqual(objects.keys(1), []);
});

test('an organization Sentry does not confirm, or a refused call, stores nothing', async () => {
  const answers: [string, () => Response][] = [
    [AUTHORIZE, status(400)],
    [AUTHORIZE, () => Response.json({ token: 'two words', expiresAt: later(1) })],
    [AUTHORIZE, () => Response.json([])],
    [AUTHORIZE, () => Promise.reject(new TypeError('offline')) as unknown as Response],
    [FINISH, status(403)],
    [FINISH, () => Response.json({})],
    [FINISH, () => Response.json({ organization: { slug: 'evil' } })],
  ];
  for (const [route, answer] of answers) {
    github.answers.set(AUTHORIZE, grant('first-token'));
    github.answers.set(FINISH, () => Response.json({ organization: { slug: 'acme' } }));
    github.answers.set(route, answer);
    const response = await callback();
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes('secret detail'));
  }
  assert.deepEqual(objects.keys(1), []);
  assert.equal(index.entry(UUID), undefined);
});

test('a repository that left while connecting undoes both writes', async () => {
  github.answers.set(TOKENS, status(422));
  const answer = await callback();
  assert.equal(answer.status, 409);
  assert.deepEqual(objects.keys(1), []);
  assert.equal(index.entry(UUID), undefined);
});

test('a failing object during the callback is reported', async () => {
  index.failing.add('put');
  const answer = await callback();
  assert.equal(answer.status, 500);
  assert.match(answer.headers.get('Set-Cookie') as string, /Max-Age=0/);
  assert.deepEqual(objects.keys(1), []);
});

test('only an admin of the repository may connect or choose', async () => {
  for (const [query, expected] of [
    ['installation=1&repository=11', 403],
    ['installation=1&repository=99', 403],
    ['installation=0&repository=10', 404],
    ['installation=1', 404],
  ] as const) {
    assert.equal((await send(env, `/sentry/connect?${query}`)).status, expected, query);
  }
  const { state, cookies } = await start();
  const found = github.installations[0]?.repositories[0] as { admin: boolean };
  found.admin = false;
  const answer = await send(env, callbackPath(state), { cookie: cookies });
  assert.equal(answer.status, 403);
  assert.match(answer.headers.get('Set-Cookie') as string, /Max-Age=0/);
  assert.equal(calls(AUTHORIZE).length, 0);
  await connect(objects, index);
  assert.equal((await choose()).status, 403);
  assert.equal((await save()).status, 403);
});

test('without the whole configuration the new routes answer 503', async () => {
  const paths: [string, Record<string, string>?][] = [
    ['/sentry/connect?installation=1&repository=10'],
    ['/sentry/callback'],
    ['/settings/sentry/project'],
    ['/settings/sentry/project', {}],
    ['/settings/sentry/revoke', {}],
  ];
  for (const missing of ['SENTRY_INTEGRATION_CLIENT_ID', 'SENTRY_INTEGRATION_CLIENT_SECRET', 'SENTRY_INTEGRATION_SLUG', 'SENTRY_INSTALLATIONS', 'INSTALLATIONS']) {
    for (const [path, form] of paths) {
      assert.equal((await send({ ...env, [missing]: undefined }, path, { form })).status, 503, `${missing} ${path}`);
    }
  }
  for (const [path, form] of paths) {
    assert.equal((await send({ ...env, GITHUB_APP_CLIENT_ID: undefined }, path, { form })).status, 503);
  }
  await connect(objects, index);
  assert.equal((await send({ ...env, GITHUB_APP_ID: undefined }, '/sentry/callback')).status, 503);
  assert.equal((await save({}, { ...env, GITHUB_APP_PRIVATE_KEY: undefined })).status, 503);
});

test('a browser without a session is asked to sign in', async () => {
  const answer = await send(env, '/sentry/connect?installation=1&repository=10', { cookie: '' });
  assert.equal(answer.status, 403);
  assert.match(await answer.text(), /Sign in with GitHub/);
});

const choose = (query = `installation=1&repository=10&connection=${UUID}`) => send(env, `/settings/sentry/project?${query}`);
const save = (over: Record<string, string> = {}, with_: Env = env) => send(with_, '/settings/sentry/project', {
  form: { installation: '1', repository: '10', connection: UUID, project: 'web', ...over },
});
const section = (repository = 10) =>
  (objects.storage(1).data.get(`repo:${repository}`) as { sections: { sentry?: Record<string, unknown> } } | undefined)?.sections.sentry;

test('the project page suggests the organization\'s projects and never shows the token', async () => {
  await connect(objects, index);
  const answer = await choose();
  assert.equal(answer.status, 200);
  const text = await answer.text();
  assert.match(text, /<option value="web"><\/option><option value="api"><\/option><\/datalist>/);
  assert.match(text, /filed into Acme\/one/);
  assert.ok(!text.includes('sentry-token'));
  assert.equal(calls(PROJECTS)[0]?.auth, 'Bearer sentry-token');

  github.answers.set(PROJECTS, () => Response.json({}));
  assert.equal((await choose()).status, 200);
});

test('a bad address, a missing connection and another user\'s connection are refused', async () => {
  for (const query of [`repository=10&connection=${UUID}`, `installation=1&connection=${UUID}`, 'installation=1&repository=10&connection=x']) {
    assert.equal((await choose(query)).status, 404);
  }
  assert.equal((await choose()).status, 404);
  assert.equal((await save()).status, 404);
  await connect(objects, index, { userId: 6 });
  assert.equal((await choose()).status, 403);
  assert.equal((await save()).status, 403);
  assert.equal(calls(PROJECTS).length + calls(PROJECT).length, 0);
});

test('choosing a project saves its id, slug and region, replacing an internal connection', async () => {
  await connect(objects, index);
  await putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'sentry', { clientSecret: 'old' });
  const answer = await save({ workflow: 'deploy.yml', sourceDir: 'src' });
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get('Location'), '/settings?installation=1');
  assert.deepEqual({ ...section(), setAt: '' }, {
    sentryInstallation: UUID,
    organization: 'acme',
    region: 'de',
    projectId: '42',
    projectSlug: 'web',
    verification: { workflow: 'deploy.yml', sourceDir: 'src' },
    setBy: { id: 5, login: 'alice' },
    setAt: '',
  });
  github.answers.set(PROJECT, project({ organization: { links: { regionUrl: 'https://us.sentry.io' } } }));
  assert.equal((await save()).status, 303);
  assert.equal(section()?.region, 'us');
  assert.equal(section()?.verification, undefined);
});

test('a project that files into another repository is refused', async () => {
  await connect(objects, index);
  assert.equal((await save()).status, 303);
  const answer = await save({ repository: '12' });
  assert.equal(answer.status, 409);
  assert.match(await answer.text(), /Disconnect Sentry there first/);
  assert.equal(section(12), undefined);
});

test('a choice that cannot be trusted or completed is not saved', async () => {
  await connect(objects, index);
  for (const over of [{ connection: 'x' }, { project: '../x' }, { workflow: 'deploy.yml' }] as Record<string, string>[]) {
    assert.equal((await save(over)).status, 400);
  }
  assert.equal((await send(env, '/settings/sentry/project', { form: { connection: UUID }, origin: null })).status, 403);
  for (const links of [{ regionUrl: 'https://evil.example' }, { regionUrl: 'toString' }, {}, undefined]) {
    github.answers.set(PROJECT, project({ organization: { links } }));
    assert.equal((await save()).status, 502);
  }
  for (const answer of [project({ id: 'x' }), () => Response.json(null), project({ organization: 1 })]) {
    github.answers.set(PROJECT, answer);
    assert.equal((await save()).status, 502);
  }
  github.answers.set(PROJECT, status(404));
  const missing = await save();
  assert.equal(missing.status, 400);
  assert.match(await missing.text(), /no such project/);
  assert.equal(section(), undefined);

  github.answers.set(PROJECT, project());
  github.answers.set(TOKENS, status(422));
  assert.equal((await save()).status, 409);
  assert.equal(section(), undefined);
});

test('a connection removed or a failing object while saving is reported', async () => {
  await connect(objects, index);
  objects.before = async (id, command) => {
    if (command === 'save-sentry-project') objects.storage(id).data.delete(`sentry-auth:${UUID}`);
  };
  assert.equal((await save()).status, 404);
  await connect(objects, index);
  objects.before = async (id, command) => {
    if (command === 'save-sentry-project') await connect(objects, index, { userId: 6 });
  };
  assert.equal((await save()).status, 403);
  objects.before = async () => {};
  await connect(objects, index);
  objects.failing.add('1 save-sentry-project');
  assert.equal((await save()).status, 500);
  objects.failing = new Set(['1 sentry-token']);
  assert.equal((await choose()).status, 500);
});

test('a refused token is replaced once, and an unreachable Sentry suggests reconnecting', async () => {
  await connect(objects, index);
  github.answers.set(AUTHORIZE, grant('second-token'));
  github.answers.set(PROJECTS, inTurn(status(401), status(401), () => Response.json([])));
  assert.equal((await choose()).status, 200);
  assert.equal(calls(PROJECTS).at(-1)?.auth, 'Bearer second-token');
  assert.equal(calls(AUTHORIZE).length, 1);

  const offline = () => {
    throw new TypeError('offline');
  };
  for (const answer of [status(401), status(500), offline]) {
    github.answers.set(PROJECTS, answer);
    const response = await choose();
    assert.equal(response.status, 502);
    assert.match(await response.text(), /remove the connection/);
  }
  assert.equal((await choose()).status, 502);
  await connect(objects, index, { expiresAt: later(-1000) });
  github.answers.set(AUTHORIZE, status(404));
  assert.equal((await choose()).status, 502);
});

const revoke = (over: Record<string, string> = {}, options: { origin?: string | null; cookie?: string } = {}) =>
  send(env, '/settings/sentry/revoke', { form: { installation: '1', connection: UUID, ...over }, ...options });

test('the settings page offers the connection, the project choice and the removal to its owner', async () => {
  await connect(objects, index);
  await connect(objects, index, { sentryInstallation: OTHER_UUID, userId: 6 });
  await save();
  const text = await (await send(env, '/settings?installation=1')).text();
  assert.match(text, /href="\/sentry\/connect\?installation=1&amp;repository=10"/);
  assert.ok(text.includes(`href="/settings/sentry/project?installation=1&amp;repository=10&amp;connection=${UUID}"`));
  assert.ok(!text.includes(`repository=10&amp;connection=${OTHER_UUID}`));
  assert.match(text, /Sentry connections for Acme/);
  assert.match(text, /connected by bob/);
  assert.equal(text.match(/action="\/settings\/sentry\/revoke"/g)?.length, 1);
  assert.match(text, /Use an internal integration instead/);
  assert.match(text, /Organization: acme<\/li><li>Region: de<\/li><li>Project: web<\/li><li>Verification: not set/);
  assert.ok(!text.includes('Client secret: set'));
  assert.ok(!text.includes('sentry-token'));

  const without = await (await send({ ...env, SENTRY_INTEGRATION_SLUG: undefined }, '/settings?installation=1')).text();
  assert.ok(!without.includes('/sentry/connect'));
  assert.ok(!without.includes('Sentry connections'));
  assert.match(without, /Organization: acme/);
});

test('a page with no connection says so', async () => {
  const text = await (await send(env, '/settings?installation=1')).text();
  assert.match(text, /No Sentry connection yet/);
});

test('the owner removes a connection with its project choices', async () => {
  await connect(objects, index);
  await save();
  await putSection(1, objects.store(), { id: 12, fullName: 'Acme/two' }, 'retest', true);
  await save({ repository: '12', project: 'web' });
  const answer = await revoke();
  assert.equal(answer.status, 200);
  assert.match(await answer.text(), /uninstall Nibfin Plus/);
  assert.deepEqual(objects.keys(1), ['repo:12']);
  assert.equal(index.entry(UUID), undefined);
  assert.equal((await revoke()).status, 404);
});

test('nobody else removes a connection', async () => {
  await connect(objects, index, { userId: 6 });
  assert.equal((await revoke()).status, 404);
  assert.equal((await revoke({ installation: '99' })).status, 404);
  assert.equal((await revoke({ connection: 'x' })).status, 400);
  assert.equal((await revoke({ installation: '' })).status, 400);
  assert.equal((await revoke({}, { origin: null })).status, 403);
  assert.equal((await revoke({}, { cookie: '' })).status, 403);
  github.answers.set('GET /user/installations', status(500));
  assert.equal((await revoke()).status, 502);
  github.answers.delete('GET /user/installations');
  assert.equal(index.entry(UUID), 1);
  await connect(objects, index);
  index.failing.add('drop');
  assert.equal((await revoke()).status, 500);
});

test('the signature of a client JWT is made with the client secret', async () => {
  await connect(objects, index, { expiresAt: later(60_000) });
  github.answers.set(AUTHORIZE, grant('second-token'));
  assert.equal((await choose()).status, 200);
  const [call] = calls(AUTHORIZE);
  assert.deepEqual(JSON.parse(call?.body as string), { grant_type: 'urn:sentry:params:oauth:grant-type:jwt-bearer' });
  const [header, claims, signature] = (call?.auth as string).replace('Bearer ', '').split('.') as [string, string, string];
  const hmac = createHmac('sha256', APP.SENTRY_INTEGRATION_CLIENT_SECRET).update(`${header}.${claims}`).digest('base64url');
  assert.equal(signature, hmac);
  const parsed = JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, number | string>;
  assert.equal(parsed.iss, APP.SENTRY_INTEGRATION_CLIENT_ID);
  assert.equal(parsed.sub, APP.SENTRY_INTEGRATION_CLIENT_ID);
  assert.equal((parsed.exp as number) - (parsed.iat as number), 60);
});
