import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, mock, test, type Mock } from 'node:test';

import { sign } from '@octokit/webhooks-methods';

import { verifySignature } from '../src/github/webhook.ts';
import worker, { type Env } from '../src/index.ts';
import { zipOf } from './filing/zip-build.ts';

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
  run: null,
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

const E2E_RUN = 'GET /repos/taco3064/nibfin-e2e/actions/runs/500';
const ARTIFACTS = `${E2E_RUN}/artifacts`;
const JOBS = `${E2E_RUN}/jobs`;
const ARCHIVE = 'GET /repos/taco3064/nibfin-e2e/actions/artifacts/9/zip';
const STORAGE = 'GET /signed/9';
const LOCATION = 'https://storage.example/signed/9?signature=abc';
const ISSUES = 'GET /repos/taco3064/nibfin-e2e/issues';
const CREATE = 'POST /repos/taco3064/nibfin-e2e/issues';
const ISSUE = 'GET /repos/taco3064/nibfin-e2e/issues/1';

const filingEnv: Env = { ...env, FILING_REPOSITORY: 'taco3064/nibfin-e2e', PLUS_FILING: 'write' };

function completed(over: { action?: string; repository?: string; owner?: unknown; run?: Record<string, unknown> } = {}) {
  return JSON.stringify({
    action: over.action ?? 'completed',
    repository: {
      full_name: over.repository ?? 'taco3064/nibfin-e2e',
      owner: 'owner' in over ? over.owner : { login: 'taco3064' },
    },
    workflow_run: {
      id: 500,
      run_attempt: 1,
      path: '.github/workflows/e2e.yml',
      conclusion: 'cancelled',
      run_started_at: '2026-11-27T09:00:00Z',
      created_at: '2026-11-27T08:00:00Z',
      display_title: 'e2e · manual',
      html_url: 'https://github.com/taco3064/nibfin-e2e/actions/runs/500',
      ...over.run,
    },
  });
}

const runEvent = (options: Options = {}) =>
  deliver({ event: 'workflow_run', body: completed(), env: filingEnv, ...options });

const requestsZip = () => zipOf([{
  name: 'requests.json',
  deflate: true,
  data: JSON.stringify({
    version: 1,
    run: { id: '500', attempt: 1, url: BODY_MARKER, marker: '<!-- nibfin-e2e:run 500 -->' },
    leg: null,
    requests: [{ title: 'Coverage gap: R1.1', body: BODY_MARKER }],
  }),
}]);

/** Answers for a run whose report uploaded a requests file with one request. */
function e2eRun(job: Record<string, unknown> = {}): void {
  const issue = {
    number: 1,
    title: 'Coverage gap: R1.1',
    state: 'open',
    html_url: 'https://github.com/taco3064/nibfin-e2e/issues/1',
    labels: [{ name: 'request' }],
    assignees: [{ login: 'taco3064' }],
  };
  Object.assign(answers, {
    [ARTIFACTS]: [json(200, {
      total_count: 1,
      artifacts: [{ id: 9, name: 'requests', expired: false, created_at: '2026-11-27T09:20:00Z' }],
    })],
    [JOBS]: [json(200, {
      jobs: [{ name: 'report', conclusion: 'success', started_at: '2026-11-27T09:10:00Z', run_attempt: 1, ...job }],
    })],
    [ARCHIVE]: [() => new Response(null, { status: 302, headers: { Location: LOCATION } })],
    [STORAGE]: [() => new Response(requestsZip())],
    [ISSUES]: [json(200, [])],
    [CREATE]: [json(201, issue)],
    [ISSUE]: [json(200, issue)],
  });
}

const filingLine = (reason: string, step: string | null = null, status: number | null = null) => ({
  reason,
  step,
  status,
  delivery: 'delivery-1',
  repository: 'taco3064/nibfin-e2e',
  issue: null,
  run: 500,
});

const ids = { delivery: 'delivery-1', repository: 'taco3064/nibfin-e2e', run: 500 };
const usable = { reason: 'filing-artifact', artifact: 'requests', state: 'usable', problem: null, requests: 1, ...ids };

test('a completed e2e run is answered with 202 and its requests are filed', async () => {
  e2eRun();
  const { response } = await runEvent();
  assert.equal(response.status, 202);
  assert.deepEqual(sent.map((call) => call.route), [
    INSTALLATION,
    ACCESS,
    ARTIFACTS,
    JOBS,
    ARCHIVE,
    STORAGE,
    ISSUES,
    ISSUES,
    CREATE,
    ISSUE,
  ]);
  assert.deepEqual(JSON.parse(sent[1]?.body as string), { permissions: { issues: 'write', actions: 'read' } });
  assert.equal(new URL(sent[3]?.url as string).search, '?filter=latest&per_page=100&page=1');
  const [archive, storage] = [sent[4] as Sent, sent[5] as Sent];
  assert.equal(archive.headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.equal(storage.url, LOCATION);
  assert.deepEqual([...storage.headers], [['user-agent', 'nibfin-plus']]);
  const created = JSON.parse(sent[8]?.body as string);
  assert.deepEqual(created.assignees, ['taco3064']);
  assert.ok(created.body.startsWith('<!-- nibfin-e2e:run 500 -->'));
  assert.deepEqual(logs(), [
    filingLine('filing-started'),
    usable,
    { reason: 'filing-decision', artifact: 'requests', title: 'Coverage gap: R1.1', decision: 'created', number: 1, ...ids },
    filingLine('filing-finished'),
  ]);
  assertNothingSensitiveLogged();
});

test('the archive is fetched without following the redirect', async () => {
  e2eRun();
  const redirects: (string | undefined)[] = [];
  const fake = globalThis.fetch;
  mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/zip')) redirects.push(init.redirect);
    return fake(url, init);
  });
  await runEvent();
  assert.deepEqual(redirects, ['manual']);
});

test('log mode reads and downloads, and writes nothing', async () => {
  e2eRun();
  await runEvent({ env: { ...filingEnv, PLUS_FILING: 'log' } });
  assert.deepEqual(sent.map((call) => call.route), [INSTALLATION, ACCESS, ARTIFACTS, JOBS, ARCHIVE, STORAGE]);
  assert.deepEqual(logs().map((line) => line.reason), [
    'filing-started',
    'filing-artifact',
    'filing-would-file',
    'filing-finished',
  ]);
  assertNothingSensitiveLogged();
});

test('the repository is matched without regard to case, and optional run fields may be absent', async () => {
  e2eRun({ conclusion: 'failure', run_attempt: undefined });
  answers[ARTIFACTS] = [json(200, { artifacts: [] })];
  const body = completed({
    repository: 'Taco3064/NibFin-E2E',
    run: { run_started_at: 'soon', display_title: undefined, html_url: undefined },
  });
  const { response } = await runEvent({ body });
  assert.equal(response.status, 202);
  const created = JSON.parse(sent.find((call) => call.route === CREATE)?.body as string);
  assert.ok(created.body.includes('https://github.com/taco3064/nibfin-e2e/actions/runs/500 (attempt 1)'));
  // Without a start of the attempt, the run's creation bounds the filing reads.
  assert.ok(sent.some((call) => call.url.includes(`since=${encodeURIComponent('2026-11-27T08:00:00Z')}`)));
});

test('workflow_run events that are not a completed e2e run to file are ignored', async () => {
  const cases: Options[] = [
    { body: 'null' },
    { body: completed({ action: 'requested' }) },
    { body: completed({ action: 'in_progress' }) },
    { body: completed({ repository: 'taco3064/other' }) },
    { body: JSON.stringify({ action: 'completed' }) },
    { body: JSON.stringify({ action: 'completed', repository: { full_name: 'taco3064/nibfin-e2e' } }) },
    { body: completed({ run: { path: '.github/workflows/ci.yml' } }) },
    { body: completed({ run: { id: 0 } }) },
    { body: completed({ run: { id: '500' } }) },
    { body: completed({ run: { run_attempt: undefined } }) },
    { env: { ...filingEnv, FILING_REPOSITORY: undefined } },
    { env: { ...filingEnv, PLUS_FILING: undefined } },
    { env: { ...filingEnv, PLUS_FILING: 'Write' } },
    { event: 'issues' },
  ];
  for (const options of cases) {
    const { response, pending } = await runEvent(options);
    assert.equal(response.status, 200, JSON.stringify(options));
    assert.equal(await response.text(), 'ignored');
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.equal(output.mock.callCount(), 0);
});

test('a completed run without a start time or an owner is logged and dropped', async () => {
  const cases = [
    completed({ run: { run_started_at: undefined, created_at: 'never' } }),
    completed({ owner: undefined }),
    completed({ owner: { login: '' } }),
  ];
  for (const body of cases) {
    const { response, pending } = await runEvent({ body });
    assert.equal(response.status, 200);
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(logs(), cases.map(() => ({ ...filingLine('filing-event-unusable'), run: null })));
});

test('missing App configuration drops a completed run with a log line', async () => {
  for (const incomplete of [{ GITHUB_APP_ID: undefined }, { GITHUB_APP_PRIVATE_KEY: undefined }]) {
    const { response, pending } = await runEvent({ env: { ...filingEnv, ...incomplete } });
    assert.equal(response.status, 200);
    assert.equal(pending.length, 0);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(logs(), [filingLine('app-config-missing'), filingLine('app-config-missing')]);
});

test('an attempt that a newer one replaced files nothing', async () => {
  e2eRun({ run_attempt: 2 });
  await runEvent();
  assert.deepEqual(sent.map((call) => call.route), [INSTALLATION, ACCESS, ARTIFACTS, JOBS]);
  assert.deepEqual(logs().map((line) => line.reason), ['filing-started', 'filing-superseded', 'filing-finished']);
});

for (const [name, route, answer, step, status] of [
  ['token', ACCESS, failure, 'token', 502],
  ['artifacts list', ARTIFACTS, failure, 'filing', 502],
  ['jobs read', JOBS, unreachable, 'filing', null],
  ['artifacts answer without a list', ARTIFACTS, json(200, null), 'filing', null],
] as const) {
  test(`a failing ${name} is logged and the run dropped`, async () => {
    e2eRun();
    answers[route] = [answer];
    await runEvent();
    assert.equal(sent.at(-1)?.route, route);
    assert.deepEqual(logs(), [
      filingLine('filing-started'),
      filingLine('github-api-failed', step, status),
      filingLine('filing-finished'),
    ]);
    assertNothingSensitiveLogged();
  });
}

const tooLarge = 16 * 1024 * 1024 + 1;
const endless = () => new Response(new ReadableStream({
  pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
}));

for (const [name, route, answer, tries, status] of [
  ['the artifact answers without a redirect', ARCHIVE, json(410, {}), 4, 410],
  ['the redirect has no Location', ARCHIVE, () => new Response(null, { status: 302 }), 4, 302],
  ['the storage refuses', STORAGE, failure, 4, 502],
  ['the storage cannot be reached', STORAGE, unreachable, 4, null],
  ['the declared size is over the cap', STORAGE, () => new Response('x', { headers: { 'Content-Length': `${tooLarge}` } }), 1, 200],
  ['the body is over the cap', STORAGE, endless, 1, 200],
  ['the answer has no body', STORAGE, () => new Response(null), 0, null],
] as const) {
  test(`when ${name}, the artifact is unusable and its job is filed`, async () => {
    e2eRun();
    answers[route] = [answer];
    await runEvent({ env: { ...filingEnv, PLUS_FILING: 'log' } });
    if (tries) assert.equal(sent.filter((call) => call.route === route).length, tries);
    const lines = logs();
    if (tries) assert.deepEqual(lines[1], filingLine('github-api-failed', 'artifact', status));
    const artifact = lines.find((line) => line.reason === 'filing-artifact');
    assert.equal(artifact?.problem, tries ? 'download failed' : 'bad zip');
    assert.equal(lines.find((line) => line.reason === 'filing-would-file')?.title, 'Job failed: report');
    assertNothingSensitiveLogged();
  });
}
