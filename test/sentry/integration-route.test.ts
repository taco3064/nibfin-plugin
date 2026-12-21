/* The one webhook address of the Sentry public integration. */
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { putSection } from '../../src/settings/store.ts';
import { MemoryIndex, MemoryObjects } from '../settings/fake.ts';
import { APP, connect, grant, later, OTHER_UUID, UUID } from '../settings/sentry-testing.ts';
import { FakeSite, REPO } from './fake.ts';
import { VERIFICATION, webhookIssue } from './testing.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { organization, region, ...verification } = VERIFICATION;
const section = {
  sentryInstallation: UUID,
  organization,
  region,
  projectId: '1',
  projectSlug: 'renamed-since',
  verification,
  setBy: { id: 5, login: 'taco3064' },
  setAt: '2026-12-10T00:00:00.000Z',
};

let site: FakeSite;
let objects: MemoryObjects;
let index: MemoryIndex;
let env: Env;
let output: Mock<typeof console.log>;

beforeEach(async () => {
  mock.restoreAll();
  site = new FakeSite();
  site.install();
  output = mock.method(console, 'log', () => {});
  objects = new MemoryObjects();
  objects.env = APP;
  index = new MemoryIndex();
  await connect(objects, index, { installation: 42 });
  await putSection(42, objects.store(), { id: 9, fullName: REPO }, 'sentry', section);
  env = { ...APP, GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: privateKey, INSTALLATIONS: objects, SENTRY_INSTALLATIONS: index };
});

const sign = (body: string, key = APP.SENTRY_INTEGRATION_CLIENT_SECRET) => createHmac('sha256', key).update(body).digest('hex');

const errorBody = (issue: Record<string, unknown> = webhookIssue(), over: Record<string, unknown> = {}) =>
  JSON.stringify({ action: 'created', installation: { uuid: UUID }, data: { issue }, ...over });

type Options = { resource?: string; signature?: string; requestId?: string; path?: string; with?: Env };

async function deliver(body: string, options: Options = {}): Promise<Response> {
  const { resource = 'issue', signature = sign(body), requestId = 'delivery-1', path = '/sentry/integration' } = options;
  const waiting: Promise<unknown>[] = [];
  const request = new Request(`https://plus.example${path}`, {
    method: 'POST',
    headers: { 'Sentry-Hook-Resource': resource, 'Sentry-Hook-Signature': signature, 'Request-ID': requestId },
    body,
  });
  const response = await worker.fetch(request, options.with ?? env, { waitUntil: (promise) => waiting.push(promise) });
  await Promise.all(waiting);
  return response;
}

const logged = () => output.mock.calls.map((call) => String(call.arguments[0])).join('\n');
const filed = () => site.posts('/issues');

test('a new error is filed into the repository chosen for its project, matched by id', async () => {
  const answer = await deliver(errorBody());
  equal(answer.status, 200);
  equal(await answer.text(), 'accepted');
  equal(filed(), 1);
  match(logged(), /"reason":"sentry-filed".*"verified":true/);
  ok(site.requests.some((r) => r.url.startsWith('https://de.sentry.io/') && r.auth === 'Bearer sentry-token'));
  ok(!logged().includes('sentry-token'));
});

test('without verification no token is read and the request waits for a person', async () => {
  await putSection(42, objects.store(), { id: 9, fullName: REPO }, 'sentry', { ...section, verification: undefined });
  objects.sent = [];
  await deliver(errorBody());
  equal(filed(), 1);
  match(logged(), /"verified":false/);
  deepEqual(objects.sent.map((s) => s.command), ['sentry-target']);
});

test('a token Sentry refuses is replaced once', async () => {
  site.expired = 'sentry-token';
  site.renewals.push(grant('second-token'));
  await deliver(errorBody());
  match(logged(), /"verified":true/);
});

test('without a usable token the error is filed unverified', async () => {
  await connect(objects, index, { installation: 42, expiresAt: later(-1) });
  site.renewals.push(() => Response.json({}, { status: 500 }));
  await deliver(errorBody());
  equal(filed(), 1);
  match(logged(), /"verified":false/);
});

test('a setter who is no longer admin drops the delivery', async () => {
  await putSection(42, objects.store(), { id: 9, fullName: REPO }, 'sentry', { ...section, setBy: { id: 6, login: 'bob' } });
  await deliver(errorBody());
  equal(filed(), 0);
  match(logged(), /sentry-connection-inactive/);
});

test('unknown installations and projects, and other events, are ignored', async () => {
  const project = (id: unknown) => errorBody(webhookIssue({ project: { id, slug: 'x' } }));
  const bodies: [string, string?][] = [
    [errorBody(webhookIssue(), { installation: { uuid: OTHER_UUID } })],
    [project('2')],
    [project(undefined)],
    [errorBody(webhookIssue({ project: null }))],
    [errorBody(webhookIssue(), { action: 'resolved' })],
    [errorBody(), 'event_alert'],
    [errorBody(webhookIssue(), { action: 'created' }), 'installation'],
  ];
  for (const [body, resource] of bodies) {
    const answer = await deliver(body, { resource });
    equal(await answer.text(), 'ignored', body);
  }
  equal(filed(), 0);
});

test('a wrong signature is refused before anything is read', async () => {
  objects.sent = [];
  for (const signature of [sign(errorBody(), 'other'), 'junk']) equal((await deliver(errorBody(), { signature })).status, 401);
  equal(objects.sent.length, 0);
});

test('malformed bodies and ids are refused', async () => {
  for (const body of ['{', '[]', errorBody(webhookIssue(), { installation: {} }), JSON.stringify({ action: 'created' })]) {
    equal((await deliver(body)).status, 400, body);
  }
  equal((await deliver(errorBody(webhookIssue(), { data: {} }))).status, 400);
  equal((await deliver(errorBody(webhookIssue({ level: 'x' })))).status, 400);
  equal((await deliver(errorBody(), { requestId: 'not valid' })).status, 400);
});

test('missing configuration answers 503, and a missing App key drops the event', async () => {
  for (const missing of ['SENTRY_INTEGRATION_CLIENT_SECRET', 'SENTRY_INTEGRATION_SLUG', 'INSTALLATIONS', 'SENTRY_INSTALLATIONS']) {
    equal((await deliver(errorBody(), { with: { ...env, [missing]: undefined } })).status, 503);
  }
  equal(await (await deliver(errorBody(), { with: { ...env, GITHUB_APP_ID: undefined } })).text(), 'dropped');
  match(logged(), /app-config-missing/);
});

test('a failing object answers 503', async () => {
  objects.failing.add('42 sentry-target');
  equal((await deliver(errorBody())).status, 503);
  match(logged(), /sentry-store-failed/);
});

const uninstall = () => deliver(
  JSON.stringify({ action: 'deleted', installation: { uuid: UUID }, data: { installation: { uuid: UUID } } }),
  { resource: 'installation' },
);

test('uninstalling in Sentry removes the connection, its project choices and the index entry', async () => {
  const answer = await uninstall();
  equal(answer.status, 200);
  deepEqual(objects.keys(42), []);
  equal(index.entry(UUID), undefined);
  match(logged(), /sentry-uninstalled/);
  equal(await (await uninstall()).text(), 'ignored');
});

test('a failed uninstall answers 503, and a repeated notice finishes it', async () => {
  index.failing.add('get');
  equal((await uninstall()).status, 503);
  index.failing = new Set(['drop']);
  equal((await uninstall()).status, 503);
  match(logged(), /sentry-uninstall-failed/);
  index.failing.clear();
  equal((await uninstall()).status, 200);
  equal(index.entry(UUID), undefined);
});

test('the internal integration\'s route never serves a section of the public one', async () => {
  const body = errorBody();
  for (const signature of [sign(body), sign(body, '')]) {
    const answer = await deliver(body, { signature, path: '/sentry?installation=42&repository=9' });
    equal(answer.status, 401);
  }
  equal(filed(), 0);
});

test('a failed Sentry read other than a refused token is not retried with a new one', async () => {
  site.sentryStatus = 500;
  await deliver(errorBody());
  match(logged(), /"verified":false/);
  equal(site.renewals.length, 0);
});
