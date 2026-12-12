/*
 * The cases of `dashboard/src/sentry-relay/file/verify.test.ts` of taco3064/gh-nibfin at commit
 * e8f3ed12a4f44f4963d2e8de210b39b9606621cb.
 */
import { deepEqual, equal, ok } from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { filingClient } from '../../src/filing/index.ts';
import { LEGACY_VERIFICATION, normalizePath, verify, type Verification } from '../../src/sentry/verify.ts';
import { ANSWER_DETAIL, frame, FakeSite, REPO, SENTRY, SENTRY_TOKEN, SHA, sentryEvent, sentryIssue } from './fake.ts';

let site: FakeSite;

beforeEach(() => {
  mock.restoreAll();
  site = new FakeSite();
  site.install();
});

const run = () =>
  verify(sentryIssue(), { repository: REPO, github: filingClient('gh'), config: { ...LEGACY_VERIFICATION, token: SENTRY_TOKEN } });
const failure = (v: Verification) => (v.verified ? '' : v.failed);
const sentryCalls = () => site.requests.filter((r) => r.url.startsWith(SENTRY));

test('normalizePath maps the accepted forms to repository paths', () => {
  const cases: [string, string][] = [
    ['../../src/components/diagram.tsx', 'dashboard/src/components/diagram.tsx'],
    ['./src/lib/format.ts', 'dashboard/src/lib/format.ts'],
    ['src/lib/format.ts', 'dashboard/src/lib/format.ts'],
    ['webpack://gh-nibfin-dashboard/src/lib/format.ts', 'dashboard/src/lib/format.ts'],
    ['webpack:///./src/lib/format.ts', 'dashboard/src/lib/format.ts'],
    ['app:///gh-nibfin/src/lib/format.ts', 'dashboard/src/lib/format.ts'],
    ['~/gh-nibfin/src/lib/format.ts', 'dashboard/src/lib/format.ts'],
    ['dashboard/src/lib/format.ts', 'dashboard/src/lib/format.ts'],
  ];
  for (const [input, want] of cases) equal(normalizePath(input, LEGACY_VERIFICATION), want, input);
});

test('normalizePath rejects everything else', () => {
  const cases = [
    'https://taco3064.github.io/gh-nibfin/_astro/index.abc.js',
    'http://localhost/src/x.ts',
    '../node_modules/react/index.js',
    'src/../../etc/passwd',
    'src//x.ts',
    'src/a b.ts',
    'dashboard/internal/x.go',
    '',
  ];
  for (const input of cases) equal(normalizePath(input, LEGACY_VERIFICATION), null, input);
});

test('verifies a release with a green run and resolved frames', async () => {
  site.event = sentryEvent([
    frame('../../src/components/diagram.tsx', 42),
    frame('../../src/lib/format.ts', 7),
    frame('../../src/components/diagram.tsx', 42),
  ]);
  deepEqual(await run(), {
    verified: true,
    release: SHA,
    frames: [
      { path: 'dashboard/src/components/diagram.tsx', line: 42, column: 5 },
      { path: 'dashboard/src/lib/format.ts', line: 7, column: 5 },
    ],
  });
  deepEqual(
    sentryCalls().map((r) => [r.url, r.auth]),
    [[`${SENTRY}organizations/na-43k/issues/1234567890/events/latest/`, `Bearer ${SENTRY_TOKEN}`]],
  );
});

test('accepts a release given as a plain string, absPath alone, and a frame without raw or column', async () => {
  site.event = {
    release: SHA,
    entries: [
      null,
      { type: 'exception', data: null },
      { type: 'exception', data: { values: [null, { stacktrace: null }] } },
      { type: 'exception', data: { values: [{ stacktrace: { frames: [null, { inApp: true, filename: '', absPath: 'src/lib/format.ts', lineNo: 3 }] } }] } },
    ],
  };
  deepEqual(await run(), { verified: true, release: SHA, frames: [{ path: 'dashboard/src/lib/format.ts', line: 3 }] });
});

const unverified: [string, (s: FakeSite) => void, string][] = [
  ['no release', (s) => (s.event = sentryEvent([frame('src/lib/format.ts')], { release: null })), 'release: missing or not a full commit SHA'],
  ['a short release', (s) => (s.event = sentryEvent([frame('src/lib/format.ts')], { release: { version: 'abc1234' } })), 'release: missing or not a full commit SHA'],
  ['a named release', (s) => (s.event = sentryEvent([frame('src/lib/format.ts')], { release: { version: 'website@1.0.0' } })), 'release: missing or not a full commit SHA'],
  ['no green Website run', (s) => s.greenRuns.clear(), 'release: no successful Website run on main'],
  ['a source map error', (s) => (s.event = sentryEvent([frame('src/lib/format.ts')], { errors: [null, { type: 'js_invalid_sourcemap_location' }] })), 'frames: source map processing error js_invalid_sourcemap_location'],
  ['no in-app frame', (s) => (s.event = sentryEvent([])), 'frames: no in-app frame'],
  ['an unresolved frame (raw URL)', (s) => (s.event = sentryEvent([frame('src/lib/format.ts'), frame('https://taco3064.github.io/gh-nibfin/_astro/index.abc123.js')])), 'frames: 1 not resolved to dashboard/src/'],
  ['a frame equal to its raw frame', (s) => (s.event = sentryEvent([frame('src/lib/format.ts', 3, 'src/lib/format.ts')])), 'frames: 0 not resolved to dashboard/src/'],
  ['a frame outside the repository', (s) => (s.event = sentryEvent([frame('../node_modules/react/index.js')])), 'frames: 0 not resolved to dashboard/src/'],
  ['a frame without a name', (s) => (s.event = sentryEvent([frame('')])), 'frames: 0 not resolved to dashboard/src/'],
  ['a frame without a line', (s) => (s.event = sentryEvent([frame('src/lib/format.ts', 0)])), 'frames: 0 not resolved to dashboard/src/'],
  ['a path missing at the release', (s) => (s.event = sentryEvent([frame('src/lib/gone.ts')])), `frames: dashboard/src/lib/gone.ts not in the repository at ${SHA.slice(0, 7)}`],
  ['a truncated tree', (s) => s.trees.set(SHA, { paths: ['dashboard/src/lib/format.ts'], truncated: true }), 'frames: tree truncated'],
  ['a Sentry API error', (s) => (s.sentryStatus = 403), 'sentry api: HTTP 403'],
  ['an unexpected Sentry answer', (s) => (s.event = []), 'sentry api: unexpected answer'],
];

test('is unverified when any check fails', async () => {
  for (const [name, arrange, failed] of unverified) {
    mock.restoreAll();
    site = new FakeSite();
    arrange(site);
    site.install();
    const v = await run();
    equal(v.verified, false, name);
    equal(failure(v), failed, name);
  }
});

test('is unverified with a tree answer that has no list', async () => {
  mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith(SENTRY)) return Response.json(sentryEvent([frame('src/lib/format.ts')]));
    return Response.json(url.includes('/git/trees/') ? {} : { total_count: 1 });
  });
  equal(failure(await run()), 'frames: unexpected tree answer');
});

test('is unverified without a configuration and calls nothing', async () => {
  deepEqual(await verify(sentryIssue(), { repository: REPO, github: filingClient('gh') }), {
    verified: false,
    failed: 'not configured',
    release: undefined,
  });
  equal(site.requests.length, 0);
});

test('retries a Sentry error before giving up and never shows its body', async () => {
  site.sentryStatus = 500;
  const v = await run();
  equal(sentryCalls().length, 4);
  ok(sentryCalls().every((r) => r.signal instanceof AbortSignal));
  equal(failure(v), 'sentry api: HTTP 500');
  ok(!JSON.stringify(v).includes(ANSWER_DETAIL));
});

test('names no answer, or the status of an answer that is not JSON, without the body', async () => {
  mock.method(globalThis, 'fetch', async () => {
    throw new TypeError(ANSWER_DETAIL);
  });
  equal(failure(await run()), 'sentry api: no response');
  mock.method(globalThis, 'fetch', async () => new Response(ANSWER_DETAIL));
  equal(failure(await run()), 'sentry api: HTTP 200');
});

test('turns a GitHub failure into unverified instead of throwing', async () => {
  site.trees.clear();
  const v = await run();
  equal(v.verified, false);
  equal(failure(v), `check failed: GitHub GET /repos/${REPO}/git/trees/${SHA}?recursive=1 returned 404`);
});

test('maps frame paths for another source directory, with or without a site base', () => {
  const nested = { sourceDir: 'apps/web/lib', siteBase: 'docs' };
  const cases: [string, string | null][] = [
    ['app:///docs/lib/a.ts', 'apps/web/lib/a.ts'],
    ['apps/web/lib/a.ts', 'apps/web/lib/a.ts'],
    ['../../lib/a.ts', 'apps/web/lib/a.ts'],
    ['dashboard/src/a.ts', null],
    ['gh-nibfin/lib/a.ts', null],
  ];
  for (const [input, want] of cases) equal(normalizePath(input, nested), want, input);
  equal(normalizePath('src/a.ts', { sourceDir: 'src' }), 'src/a.ts');
  equal(normalizePath('docs/src/a.ts', { sourceDir: 'src' }), null);
  // A directory whose first and last segments match is not prefixed twice.
  equal(normalizePath('a/a/x.ts', { sourceDir: 'a/a' }), 'a/a/x.ts');
});

const runsCalls = () => site.requests.filter((r) => r.url.includes('/actions/workflows/'));

test('the operator default checks deploy.yml', async () => {
  equal(LEGACY_VERIFICATION.workflow, 'deploy.yml');
  equal((await run()).verified, true);
  ok(runsCalls().every((r) => r.url.includes('/actions/workflows/deploy.yml/runs?')));
});

test('accepts a workflow_dispatch run on main and a push run', async () => {
  site.greenRuns.set(SHA, { event: 'workflow_dispatch', branch: 'main', conclusion: 'success' });
  equal((await run()).verified, true);
  equal(runsCalls().length, 2);
  mock.restoreAll();
  site = new FakeSite();
  site.install();
  equal((await run()).verified, true);
  equal(runsCalls().length, 1);
});

test('rejects runs of other events, other branches and unsuccessful runs', async () => {
  const cases: [string, string, string][] = [
    ['pull_request', 'main', 'success'],
    ['workflow_run', 'main', 'success'],
    ['workflow_dispatch', 'dev', 'success'],
    ['push', 'main', 'failure'],
  ];
  for (const [event, branch, conclusion] of cases) {
    mock.restoreAll();
    site = new FakeSite();
    site.greenRuns.set(SHA, { event, branch, conclusion });
    site.install();
    const v = await run();
    equal(failure(v), 'release: no successful Website run on main', `${event} ${branch} ${conclusion}`);
    ok(runsCalls().length <= 2);
  }
});
