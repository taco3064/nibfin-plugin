/* Deliveries of connections saved on the settings page, each named by its webhook URL. */
import { deepEqual, equal, ok } from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import type { SentryConnection } from '../../src/sentry/connection.ts';
import { putSection } from '../../src/settings/store.ts';
import type { FakeIssue } from '../filing/fake.ts';
import { environment, MemoryObjects } from '../settings/fake.ts';
import { FakeSite, frame, SHA, sentryEvent } from './fake.ts';
import { webhookIssue } from './testing.ts';

const REQUEST_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const US = 'https://us.sentry.io/api/0/';

type Tenant = { installation: number; repository: number; fullName: string; connection: SentryConnection };

const tenant = (installation: number, repository: number, login: string): Tenant => ({
  installation,
  repository,
  fullName: `${login}/site`,
  connection: {
    organization: `${login}-org`,
    region: 'us',
    projectSlug: 'nibfin-website',
    clientSecret: `${login}-client-secret`,
    setBy: { id: installation * 100, login },
    setAt: '2026-12-10T00:00:00.000Z',
  },
});

const alice = tenant(1, 10, 'alice');
const bob = tenant(2, 20, 'bob');

let site: FakeSite;
let objects: MemoryObjects;
let env: Env;
let output: Mock<typeof console.log>;
/** The ids of the admins by login, as the permission read answers. */
let permissions: Map<string, string>;
/** Installations no token is issued for. */
let removed: Set<number>;
let sentryRequests: { url: string; auth: string | null }[];

beforeEach(async () => {
  mock.restoreAll();
  site = new FakeSite();
  // Created Issues are dated like the deliveries, for the daily cap.
  site.clock = Date.now();
  site.install();
  const filing = globalThis.fetch as unknown as (url: string, init: RequestInit) => Promise<Response>;
  permissions = new Map([['alice', 'admin'], ['bob', 'admin']]);
  removed = new Set();
  sentryRequests = [];
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const token = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
    if (token) {
      const id = Number(token[1]);
      return removed.has(id) ? Response.json({}, { status: 404 }) : Response.json({ token: `token-${id}` }, { status: 201 });
    }
    const permission = /\/collaborators\/(\w+)\/permission$/.exec(url);
    if (permission) {
      const login = permission[1] as string;
      return Response.json({ permission: permissions.get(login), user: { id: login === 'alice' ? 100 : 200 } });
    }
    if (url.startsWith(US)) {
      sentryRequests.push({ url, auth: new Headers(init.headers).get('Authorization') });
      return Response.json(site.event);
    }
    return filing(url, init);
  });
  output = mock.method(console, 'log', () => {});
  objects = new MemoryObjects();
  env = environment(objects);
  for (const each of [alice, bob]) await connect(each);
});

const connect = ({ installation, repository, fullName, connection }: Tenant) =>
  putSection(installation, objects.store(), { id: repository, fullName }, 'sentry', connection);

type Options = { signedWith?: string; query?: string; issue?: Record<string, unknown>; env?: Env; requestId?: string };

async function deliver(to: Tenant, options: Options = {}) {
  const body = JSON.stringify({ action: 'created', data: { issue: webhookIssue(options.issue) } });
  const secret = options.signedWith ?? to.connection.clientSecret;
  const query = options.query ?? `installation=${to.installation}&repository=${to.repository}`;
  const headers = {
    'Sentry-Hook-Resource': 'issue',
    'Sentry-Hook-Signature': createHmac('sha256', secret).update(body).digest('hex'),
    'Request-ID': options.requestId ?? REQUEST_ID,
  };
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    new Request(`https://plus.example/sentry?${query}`, { method: 'POST', headers, body }),
    options.env ?? env,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  const callsAtAnswer = site.requests.length;
  await Promise.all(pending);
  return { status: response.status, text: await response.text(), callsAtAnswer };
}

const logs = (): Record<string, unknown>[] => output.mock.calls.map((call) => JSON.parse(call.arguments[0] as string));
const issues = (of: Tenant) => site.repo(of.fullName);

test('files in the connection\'s repository, assigned to the admin who saved it', async () => {
  const answer = await deliver(alice);
  deepEqual([answer.status, answer.text, answer.callsAtAnswer], [200, 'accepted', 0]);
  const filed = issues(alice)[0] as FakeIssue;
  deepEqual([filed.title, filed.assignees, filed.labels], ['Website error: NIBFIN-WEBSITE-1A', ['alice'], ['request', 'pause']]);
  ok(filed.body.includes('Verification: not configured for this connection; filed without checking against a deployed build'));
  ok(filed.body.includes('waits for a person to remove `pause`'));
  deepEqual(issues(bob), []);
  equal(sentryRequests.length, 0);
  deepEqual(logs().map((line) => [line.reason, line.installation, line.repository]), [['sentry-filed', 1, 10]]);
});

test('one connection\'s secret never reaches another\'s repository', async () => {
  const refused = [
    await deliver(bob, { signedWith: alice.connection.clientSecret }),
    await deliver(alice, { query: 'installation=2&repository=20' }),
    await deliver(alice, { query: 'installation=1&repository=20' }),
    await deliver(alice, { query: 'installation=3&repository=10' }),
    await deliver(alice, { query: 'installation=1' }),
    await deliver(alice, { query: 'repository=10' }),
    await deliver(alice, { query: 'installation=x&repository=10' }),
  ];
  for (const answer of refused) deepEqual([answer.status, answer.text], [401, 'not configured']);
  equal(site.requests.length, 0);
  equal(output.mock.callCount(), 0);
});

test('only the connection\'s own project is filed', async () => {
  equal((await deliver(alice, { issue: { project: { slug: 'other' } } })).text, 'ignored');
  equal(site.requests.length, 0);
});

test('the daily cap and the de-duplication are each connection\'s own', async () => {
  for (let n = 1; n <= 6; n += 1) await deliver(alice, { issue: { shortId: `WEB-${n}` }, requestId: `a-${n}` });
  equal(issues(alice).length, 5);
  equal(logs().at(-1)?.reason, 'sentry-daily-cap');
  await deliver(bob, { issue: { shortId: 'WEB-1' } });
  deepEqual(issues(bob).map((issue) => issue.title), ['Website error: WEB-1']);
  await deliver(bob, { issue: { shortId: 'WEB-1' }, requestId: 'again' });
  equal(issues(bob).length, 1);
  equal(issues(bob)[0]?.comments.length, 1);
});

test('nothing is filed once the setter is no longer admin or Plus has left', async () => {
  permissions.set('alice', 'write');
  equal((await deliver(alice)).status, 200);
  removed.add(2);
  equal((await deliver(bob)).status, 200);
  deepEqual(site.writes, []);
  deepEqual(logs().map((line) => [line.reason, line.installation]), [['sentry-connection-inactive', 1], ['sentry-connection-inactive', 2]]);
});

test('checks the error against the deployed build when the connection says how', async () => {
  alice.connection.apiToken = 'alice-api-token';
  alice.connection.verification = { workflow: 'website.yml', sourceDir: 'apps/web/lib', siteBase: 'docs' };
  await connect(alice);
  delete alice.connection.apiToken;
  delete alice.connection.verification;
  site.event = sentryEvent([frame('app:///docs/lib/a.ts', 3)]);
  site.trees.set(SHA, { paths: ['apps/web/lib/a.ts'] });
  await deliver(alice);
  deepEqual(sentryRequests, [{
    url: `${US}organizations/alice-org/issues/1234567890/events/latest/`,
    auth: 'Bearer alice-api-token',
  }]);
  const filed = issues(alice)[0] as FakeIssue;
  deepEqual(filed.labels, ['request']);
  ok(filed.body.includes('- `apps/web/lib/a.ts:3:5`'));
});

test('a token without verification fields, or fields without a token, does not verify', async () => {
  const cases: Partial<SentryConnection>[] = [
    { apiToken: 'alice-api-token' },
    { verification: { workflow: 'website.yml', sourceDir: 'src' } },
  ];
  for (const [at, extra] of cases.entries()) {
    await connect({ ...alice, connection: { ...alice.connection, ...extra } });
    await deliver(alice, { issue: { shortId: `WEB-${at}` } });
    ok(issues(alice)[at]?.body.includes('Verification: not configured'));
  }
  equal(sentryRequests.length, 0);
});

test('a missing App configuration drops the event', async () => {
  for (const missing of [{ GITHUB_APP_ID: undefined }, { GITHUB_APP_PRIVATE_KEY: undefined }]) {
    equal((await deliver(alice, { env: { ...env, ...missing } })).text, 'dropped');
  }
  deepEqual(logs().map((line) => line.reason), ['app-config-missing', 'app-config-missing']);
});

test('a failing object or a missing binding answers 503', async () => {
  objects.failing.add('1 get-repositories');
  equal((await deliver(alice)).status, 503);
  equal((await deliver(alice, { env: { ...env, INSTALLATIONS: undefined } })).status, 503);
  deepEqual(logs().map((line) => [line.reason, line.installation]), [['sentry-store-failed', 1], ['sentry-store-failed', 1]]);
});

async function github(event: string, payload: unknown): Promise<number> {
  const body = JSON.stringify(payload);
  const headers = {
    'X-GitHub-Event': event,
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
  };
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body });
  return (await worker.fetch(request, env, { waitUntil: () => {} })).status;
}

test('removing the repository or the installation deletes the connection and its secret', async () => {
  equal(await github('installation_repositories', {
    action: 'removed',
    installation: { id: 1 },
    repositories_removed: [{ id: 10 }],
  }), 200);
  equal(await github('installation', { action: 'deleted', installation: { id: 2 } }), 200);
  deepEqual([objects.keys(1), objects.keys(2)], [[], []]);
  equal((await deliver(alice)).status, 401);
  equal((await deliver(bob)).status, 401);
});
