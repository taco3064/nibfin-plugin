import assert from 'node:assert/strict';
import { beforeEach, mock, test, type Mock } from 'node:test';

import {
  openSession,
  openState,
  readCookie,
  sealSession,
  SESSION_COOKIE,
  signState,
  STATE_COOKIE,
} from '../../src/session/cookie.ts';
import { CLIENT_SECRET, environment, FakeGitHub, MemoryObjects, ORIGIN, send, session, USER_TOKEN } from './fake.ts';

const EXCHANGE = 'POST /login/oauth/access_token';
const USER = 'GET /user';

let github: FakeGitHub;
let output: Mock<typeof console.log>;
const env = environment(new MemoryObjects());

beforeEach(() => {
  mock.restoreAll();
  github = new FakeGitHub();
  github.install();
  github.answers.set(EXCHANGE, () => Response.json({ access_token: USER_TOKEN, expires_in: 28800 }));
  github.answers.set(USER, () => Response.json({ id: 5, login: 'alice' }));
  output = mock.method(console, 'log', () => {});
});

async function signIn() {
  const started = await send(env, '/login', { cookie: '' });
  const set = started.headers.get('Set-Cookie') as string;
  const location = new URL(started.headers.get('Location') as string);
  return { started, set, location, cookie: set.slice(0, set.indexOf(';')), state: location.searchParams.get('state') as string };
}

const callback = (state: string, cookie: string) => send(env, `/login/callback?code=abc&state=${state}`, { cookie });

test('sign-in redirects to GitHub and sets a short-lived signed state cookie', async () => {
  const { started, set, location } = await signIn();
  assert.equal(started.status, 303);
  assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(location.searchParams.get('client_id'), 'client-id');
  assert.equal(location.searchParams.get('redirect_uri'), `${ORIGIN}/login/callback`);
  assert.match(set, /^__Host-plus-state=.*; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
});

test('the callback sets an encrypted session that does not show the token', async () => {
  const { state, cookie } = await signIn();
  const answer = await callback(state, cookie);
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get('Location'), '/settings');
  const [set = '', cleared = ''] = answer.headers.getSetCookie();
  assert.match(set, /^__Host-plus-session=.*; Max-Age=3600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  assert.match(cleared, /^__Host-plus-state=; Max-Age=0/);
  const value = set.slice(set.indexOf('=') + 1, set.indexOf(';'));
  assert.ok(!value.includes(USER_TOKEN));
  const opened = await openSession(CLIENT_SECRET, value);
  assert.deepEqual([opened?.userId, opened?.login, opened?.token], [5, 'alice', USER_TOKEN]);
});

test('the session ends with the token, and a form-encoded grant is read', async () => {
  github.answers.set(EXCHANGE, () => new Response(`access_token=${USER_TOKEN}&expires_in=60`));
  const first = await signIn();
  assert.match((await callback(first.state, first.cookie)).headers.get('Set-Cookie') as string, /Max-Age=60;/);
  github.answers.set(EXCHANGE, () => Response.json({ access_token: USER_TOKEN }));
  const second = await signIn();
  assert.match((await callback(second.state, second.cookie)).headers.get('Set-Cookie') as string, /Max-Age=3600;/);
});

test('a wrong, missing, altered or expired state is refused before any call', async () => {
  const { state, cookie } = await signIn();
  const expired = `${STATE_COOKIE}=${await signState(CLIENT_SECRET, state, Date.now() - 1)}`;
  const altered = cookie.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
  for (const [query, sent] of [['other', cookie], [state, ''], [state, altered], [state, expired]] as const) {
    const answer = await callback(query, sent);
    assert.equal(answer.status, 400);
    assert.match(answer.headers.get('Set-Cookie') as string, /Max-Age=0/);
  }
  assert.equal(github.calls.length, 0);
  assert.equal(await openState(CLIENT_SECRET, null), null);
});

test('a failed exchange or user read fails the sign-in and logs no secret', async () => {
  const failures: [string, () => Response, number][] = [
    [EXCHANGE, () => new Response('no', { status: 502 }), 4],
    [EXCHANGE, () => {
      throw new TypeError('offline');
    }, 4],
    [EXCHANGE, () => Response.json({ error: 'bad_verification_code' }), 1],
    [EXCHANGE, () => new Response('null'), 1],
    [USER, () => new Response('no', { status: 502 }), 4],
    [USER, () => Response.json({ id: 'x' }), 1],
    [USER, () => Response.json({ id: 5 }), 1],
  ];
  for (const [route, answer, attempts] of failures) {
    github.answers.set(EXCHANGE, () => Response.json({ access_token: USER_TOKEN }));
    github.answers.set(USER, () => Response.json({ id: 5, login: 'alice' }));
    github.answers.set(route, answer);
    github.calls = [];
    const { state, cookie } = await signIn();
    const response = await callback(state, cookie);
    assert.equal(response.status, 502);
    assert.match(await response.text(), /Sign-in failed, try again/);
    assert.equal(github.calls.filter((call) => call.route === route).length, attempts);
  }
  const lines = output.mock.calls.map((call) => String(call.arguments[0])).join();
  assert.match(lines, /sign-in-failed/);
  assert.ok(!lines.includes(CLIENT_SECRET) && !lines.includes(USER_TOKEN));
});

test('a callback without a code is sent on with an empty one', async () => {
  const { state, cookie } = await signIn();
  assert.equal((await send(env, `/login/callback?state=${state}`, { cookie })).status, 303);
});

test('a tampered, expired or foreign session means signed out', async () => {
  const value = await sealSession(CLIENT_SECRET, session());
  assert.ok(await openSession(CLIENT_SECRET, value));
  const altered = `${value.slice(0, -4)}${value.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
  const expired = await sealSession(CLIENT_SECRET, session({ exp: Date.now() - 1 }));
  for (const bad of [altered, expired, 'not base64!', null]) assert.equal(await openSession(CLIENT_SECRET, bad), null);
  assert.equal(await openSession('another-secret', value), null);
  for (const bad of [altered, expired]) {
    const page = await send(env, '/settings', { cookie: `${SESSION_COOKIE}=${bad}` });
    assert.match(await page.text(), /href="\/login"/);
  }
  assert.equal(github.calls.length, 0);
  assert.equal(readCookie(new Request(ORIGIN, { headers: { Cookie: 'a=1; b=2' } }), 'b'), '2');
  assert.equal(readCookie(new Request(ORIGIN), 'b'), null);
});

test('sign-out clears the session, from the Worker\'s own origin only', async () => {
  const answer = await send(env, '/logout', { method: 'POST' });
  assert.equal(answer.status, 303);
  assert.match(answer.headers.get('Set-Cookie') as string, /^__Host-plus-session=; Max-Age=0/);
  for (const origin of [null, 'https://evil.example']) {
    const refused = await send(env, '/logout', { method: 'POST', origin });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.get('Set-Cookie'), null);
  }
});

test('without the client id or secret the page routes answer 503', async () => {
  const routes = [
    ['GET', '/login'],
    ['GET', '/login/callback'],
    ['POST', '/logout'],
    ['GET', '/settings'],
    ['POST', '/settings/mapping'],
    ['POST', '/settings/mapping/delete'],
  ] as const;
  for (const missing of [{ GITHUB_APP_CLIENT_ID: undefined }, { GITHUB_APP_CLIENT_SECRET: undefined }]) {
    for (const [method, path] of routes) {
      assert.equal((await send({ ...env, ...missing }, path, { method })).status, 503, path);
    }
  }
  assert.equal((await send({ ...env, INSTALLATIONS: undefined }, '/settings')).status, 503);
  assert.equal((await send({}, '/health')).status, 200);
  assert.match(String(output.mock.calls[0]?.arguments[0]), /app-config-missing/);
});
