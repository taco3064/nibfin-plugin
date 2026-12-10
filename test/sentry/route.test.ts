/*
 * The cases of `dashboard/src/sentry-relay/worker.test.ts` of taco3064/gh-nibfin at commit
 * e8f3ed12a4f44f4963d2e8de210b39b9606621cb, with filing in place of the repository dispatch.
 */
import { deepEqual, equal, ok } from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { MAX_TEXT } from '../../src/sentry/payload.ts';
import type { FakeIssue } from '../filing/fake.ts';
import { ANSWER_DETAIL, FakeSite, INSTALLATION_TOKEN, REPO, SENTRY_TOKEN } from './fake.ts';
import { webhookIssue } from './testing.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const SECRET = 'test-client-secret';
const REQUEST_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const env: Env = {
  SENTRY_CLIENT_SECRET: SECRET,
  SENTRY_API_TOKEN: SENTRY_TOKEN,
  SENTRY_PROJECT_SLUG: 'nibfin-website',
  SENTRY_TARGET: REPO,
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: privateKey,
};

let site: FakeSite;
let output: Mock<typeof console.log>;

function reset(): void {
  mock.restoreAll();
  site = new FakeSite();
  site.install();
  output = mock.method(console, 'log', () => {});
}

beforeEach(reset);

const sign = (body: string, key = SECRET) => createHmac('sha256', key).update(body).digest('hex');

const event = (action = 'created', issue: Record<string, unknown> = webhookIssue()) =>
  JSON.stringify({ action, installation: { uuid: 'x' }, data: { issue }, actor: { type: 'application' } });

type Options = {
  body?: string;
  resource?: string;
  signature?: string | null;
  requestId?: string | null;
  method?: string;
  env?: Env;
};

/** Sends a webhook, validly signed unless told otherwise, and waits for its background work. */
async function send(options: Options = {}) {
  const body = options.body ?? event();
  const method = options.method ?? 'POST';
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Sentry-Hook-Resource': options.resource ?? 'issue',
    'Sentry-Hook-Timestamp': '1764205200',
  });
  const signature = options.signature === undefined ? sign(body) : options.signature;
  if (signature !== null) headers.set('Sentry-Hook-Signature', signature);
  const requestId = options.requestId === undefined ? REQUEST_ID : options.requestId;
  if (requestId !== null) headers.set('Request-ID', requestId);
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    new Request('https://nibfin-plus.example/sentry', { method, headers, body: method === 'GET' ? undefined : body }),
    options.env ?? env,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  const callsAtAnswer = site.requests.length;
  await Promise.all(pending);
  return { response, text: await response.text(), pending, callsAtAnswer };
}

const logs = (): Record<string, unknown>[] => output.mock.calls.map((c) => JSON.parse(c.arguments[0] as string));

function assertNothingSensitiveLogged(): void {
  const text = output.mock.calls.map((c) => String(c.arguments[0])).join('\n');
  const bearers = site.requests.map((r) => r.auth?.replace('Bearer ', '') ?? '');
  const secrets = [SECRET, INSTALLATION_TOKEN, SENTRY_TOKEN, ANSWER_DETAIL, 'PRIVATE KEY', 'TypeError', 'secret-looking', sign(event())];
  for (const secret of [...secrets, ...bearers]) ok(!secret || !text.includes(secret), `logged: ${secret}`);
}

const line = (reason: string, rest: Record<string, unknown> = {}) => ({
  reason,
  step: null,
  status: null,
  decision: null,
  issue: null,
  shortId: 'NIBFIN-WEBSITE-1A',
  requestId: REQUEST_ID,
  verified: null,
  ...rest,
});

const filedIssue = () => site.repo(REPO)[0] as FakeIssue;

async function expectNoEffect(options: Options, status: number, label = JSON.stringify(options)) {
  const { response, pending, text } = await send(options);
  equal(response.status, status, label);
  equal(pending.length, 0, label);
  equal(site.requests.length, 0, label);
  return text;
}

test('files a signed created issue after answering, with an installation token', async () => {
  const { response, text, pending, callsAtAnswer } = await send();
  deepEqual([response.status, text, pending.length, callsAtAnswer], [200, 'accepted', 1, 0]);
  deepEqual(site.writes, [`POST /repos/${REPO}/issues`]);
  deepEqual([filedIssue().title, filedIssue().assignees], ['Website error: NIBFIN-WEBSITE-1A', ['taco3064']]);
  ok(filedIssue().body.startsWith(`<!-- nibfin-sentry-run: ${REQUEST_ID} -->\n`));
  ok(!filedIssue().body.includes('secret-looking'));
  deepEqual(logs(), [line('sentry-filed', { decision: 'created', issue: 1, verified: true })]);
  assertNothingSensitiveLogged();
});

test('files unresolved too', async () => {
  equal((await send({ body: event('unresolved') })).response.status, 200);
  ok(filedIssue().body.includes('- Action: unresolved'));
});

test('files the same body whether numeric fields are strings or numbers', async () => {
  const bodies: string[] = [];
  for (const numbers of [{ id: '55', count: '7', userCount: '3' }, { id: 55, count: 7, userCount: 3 }]) {
    reset();
    equal((await send({ body: event('created', webhookIssue(numbers)) })).response.status, 200);
    bodies.push(filedIssue().body);
  }
  equal(bodies[0], bodies[1]);
  ok(bodies[0]?.includes('- Sentry issue id: 55\n'));
});

test('answers 400 to a malformed numeric field', async () => {
  await expectNoEffect({ body: event('created', webhookIssue({ count: -3 })) }, 400);
});

test('rejects a wrong, malformed or missing signature with 401', async () => {
  const body = event();
  const signatures = [sign(body, 'other-secret'), sign(body + ' '), 'sha256=' + sign(body), sign(body).toUpperCase(), 'zz', null];
  for (const signature of signatures) await expectNoEffect({ body, signature }, 401);
  equal(output.mock.callCount(), 0);
});

test('rejects every request without a client secret and logs only that', async () => {
  for (const secret of [undefined, '']) {
    reset();
    await expectNoEffect({ env: { ...env, SENTRY_CLIENT_SECRET: secret } }, 401);
    deepEqual(logs(), [line('sentry-secret-missing', { shortId: null, requestId: null })]);
  }
});

test('other methods on the route are not found', async () => {
  for (const method of ['GET', 'PUT', 'DELETE']) await expectNoEffect({ method }, 404);
});

test('answers 400 to a signed body that is not a webhook', async () => {
  const bodies = [
    'not json',
    '[]',
    'null',
    JSON.stringify({ action: 'created', data: {} }),
    JSON.stringify({ action: 'created' }),
    JSON.stringify({ data: { issue: webhookIssue() } }),
  ];
  for (const body of bodies) await expectNoEffect({ body }, 400, body);
});

test('ignores other resources, actions and projects with 200', async () => {
  const cases: Options[] = [
    { resource: 'event_alert' },
    { resource: 'installation', body: JSON.stringify({ action: 'created', data: { installation: {} } }) },
    { body: event('resolved') },
    { body: event('assigned') },
    { body: event('archived') },
    { body: event('created', webhookIssue({ project: { slug: 'other' } })) },
    { body: event('created', webhookIssue({ project: undefined })) },
    { body: event('created', webhookIssue({ project: undefined })), env: { ...env, SENTRY_PROJECT_SLUG: undefined } },
    { env: { ...env, SENTRY_PROJECT_SLUG: undefined } },
  ];
  for (const options of cases) equal(await expectNoEffect(options, 200), 'ignored');
  equal(output.mock.callCount(), 0);
});

test('a missing or unusable Request-ID gets 400', async () => {
  for (const requestId of [null, '', 'a b', 'a-->', 'x'.repeat(65)]) await expectNoEffect({ requestId }, 400, String(requestId));
});

test('missing or malformed App configuration drops the event with a log line', async () => {
  const broken: Env[] = [
    { ...env, GITHUB_APP_ID: undefined },
    { ...env, GITHUB_APP_PRIVATE_KEY: undefined },
    { ...env, SENTRY_TARGET: undefined },
    { ...env, SENTRY_TARGET: 'taco3064/gh-nibfin,taco3064/other' },
  ];
  for (const incomplete of broken) equal(await expectNoEffect({ env: incomplete }, 200), 'dropped');
  deepEqual(logs(), broken.map(() => line('app-config-missing')));
  assertNothingSensitiveLogged();
});

test('an installation token that cannot be had is logged with its step and status', async () => {
  mock.method(globalThis, 'fetch', async () => Response.json({ message: ANSWER_DETAIL }, { status: 404 }));
  equal((await send()).response.status, 200);
  await send({ env: { ...env, GITHUB_APP_PRIVATE_KEY: 'not a key' } });
  deepEqual(logs(), [line('github-api-failed', { step: 'installation', status: 404 }), line('app-key-invalid')]);
  assertNothingSensitiveLogged();
});

test('a create that always fails is attempted four times, logged and dropped', async () => {
  site.fault('POST issues', 'before', 'before', 'before', 'before');
  equal((await send()).response.status, 200);
  equal(site.posts('/issues'), 4);
  deepEqual(logs(), [line('sentry-filing-failed', { step: 'filing', status: 502, decision: 'failed', verified: true })]);
  assertNothingSensitiveLogged();
});

test('succeeds when a retry is accepted', async () => {
  site.fault('POST issues', 'before', 'throw');
  await send();
  equal(site.posts('/issues'), 3);
  equal(site.repo(REPO).length, 1);
  equal(logs()[0]?.reason, 'sentry-filed');
});

test('logs no status when GitHub does not answer', async () => {
  site.fault('GET issues', 'throw', 'throw', 'throw', 'throw');
  await send();
  deepEqual(logs(), [line('sentry-filing-failed', { step: 'filing', decision: 'failed' })]);
  assertNothingSensitiveLogged();
});

test('a read-back mismatch is logged as a failure with the Issue number', async () => {
  site.dropOnCreate = { assignees: true };
  await send();
  deepEqual(logs(), [line('sentry-filing-failed', { step: 'filing', decision: 'failed', issue: 1, verified: true })]);
});

test('the daily cap is logged', async () => {
  for (let n = 0; n < 5; n += 1) site.open(`Website error: OLD-${n}`, { created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  await send();
  deepEqual(site.writes, []);
  deepEqual(logs(), [line('sentry-daily-cap', { decision: 'daily cap reached' })]);
});

test('every call made after the answer is time-limited', async () => {
  await send();
  ok(site.requests.length > 0);
  ok(site.requests.every((r) => r.signal instanceof AbortSignal));
});

test('files long text capped', async () => {
  const long = '\u0001"'.repeat(10_000);
  equal((await send({ body: event('created', webhookIssue({ title: long, culprit: long })) })).response.status, 200);
  const fenced = [...filedIssue().body.matchAll(/```text\n([^\n]*)\n```/g)].map((m) => Array.from(m[1] as string).length);
  deepEqual(fenced, [MAX_TEXT, MAX_TEXT]);
});

test('without SENTRY_API_TOKEN the variables\' integration files unverified', async () => {
  equal((await send({ env: { ...env, SENTRY_API_TOKEN: undefined } })).response.status, 200);
  ok(filedIssue().body.includes('Verification: not configured'));
  deepEqual([filedIssue().labels, filedIssue().assignees], [['request', 'pause'], ['taco3064']]);
});
