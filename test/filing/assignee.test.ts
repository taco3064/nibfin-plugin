/*
 * Who a request is assigned to: the login its subject names when it can be assigned, otherwise the
 * filing's assignee, and no change to the assignees of a request that is reused.
 */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { loadContext } from '../../src/filing/context.ts';
import { parseRequestsFile } from '../../src/filing/e2e-run.ts';
import { fileSubject } from '../../src/filing/file.ts';
import { journaledClient, type JournalEntry } from '../../src/filing/journal.ts';
import type { Subject } from '../../src/filing/types.ts';
import { FakeGate } from './fake.ts';
import { drain, handoff, hub, jobOf, logs, doc, plain, REPO, upload } from './job-helpers.ts';
import { E2E, file, fileAll, legSubject, runMarker, SINCE } from './helpers.ts';

const TITLE = 'Scenario failed: a';
const ISSUES = `/repos/${E2E}/issues`;
const CHECK = `/repos/${E2E}/assignees/alice`;
const subject: Subject = { title: TITLE, body: 'body text', assignee: 'alice' };

const assigneesOf = (gh: FakeGate, index = 0) => gh.repo(E2E)[index]?.assignees;
const checks = (gh: FakeGate) => gh.reads.filter((path) => path.includes('/assignees/'));
const assignableGate = () => {
  const gh = new FakeGate();
  gh.assignable.add('alice');
  return gh;
};

test('a new request is assigned only the login its subject names, in one create call', async () => {
  for (const draft of [subject, (id: string): Subject => ({ ...legSubject()(id), assignee: 'alice' })]) {
    const gh = assignableGate();
    const filed = await file(gh, '42', draft);
    assert.equal(filed.decision, 'created');
    assert.equal(filed.notAssignable, undefined);
    assert.deepEqual(gh.writes, [`POST ${ISSUES}`]);
    assert.deepEqual(assigneesOf(gh), ['alice']);
    assert.deepEqual(checks(gh), [CHECK]);
  }
});

test('a request that replaces one closed during the comment is assigned the named login', async () => {
  const gh = assignableGate();
  const open = gh.addIssue(E2E, { title: TITLE, labels: ['request'], assignees: ['bob'] });
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path.endsWith('/issues/1/comments')) open.state = 'closed';
  };
  assert.equal((await file(gh, '42', subject)).decision, 'created');
  assert.deepEqual([assigneesOf(gh, 0), assigneesOf(gh, 1)], [['bob'], ['alice']]);
});

test('without a login of its own a subject is assigned the owner and nothing is checked', async () => {
  for (const assignee of [undefined, 'taco3064']) {
    const gh = new FakeGate();
    const filed = await file(gh, '42', { ...subject, assignee });
    assert.deepEqual([filed.decision, filed.notAssignable], ['created', undefined]);
    assert.deepEqual(assigneesOf(gh), ['taco3064']);
    assert.deepEqual(checks(gh), []);
  }
});

test('a login that cannot be assigned gives the owner, and the decision names it', async () => {
  const gh = new FakeGate();
  const filed = await file(gh, '42', subject);
  assert.deepEqual([filed.decision, filed.notAssignable], ['created', 'alice']);
  assert.equal(filed.reason, 'no open request with this title; alice cannot be assigned; assigned the owner');
  assert.deepEqual(assigneesOf(gh), ['taco3064']);
  assert.deepEqual(checks(gh), [CHECK]);
});

test('a login that could change the API path is not checked', async () => {
  for (const assignee of ['../issues', 'a?b', 'a'.repeat(40)]) {
    const gh = new FakeGate();
    const filed = await file(gh, '42', { ...subject, assignee });
    assert.deepEqual([filed.decision, filed.notAssignable], ['created', assignee]);
    assert.deepEqual(assigneesOf(gh), ['taco3064']);
    assert.deepEqual(checks(gh), []);
  }
});

test('a check that fails creates nothing', async () => {
  const gh = assignableGate();
  gh.deny.set(`GET ${CHECK}`, 500);
  const filed = await file(gh, '42', subject);
  assert.deepEqual([filed.decision, filed.reason], ['failed', `GitHub GET ${CHECK} returned 500`]);
  assert.deepEqual(gh.writes, []);
});

test('a created request without the chosen login on read-back is failed', async () => {
  const gh = assignableGate();
  gh.dropOnCreate = { assignees: true };
  const filed = await file(gh, '42', subject);
  assert.equal(filed.decision, 'failed');
  assert.equal(filed.reason, 'read-back after "created": alice is not assigned');
});

test('a reused request keeps its assignees and is not judged by them', async () => {
  for (const draft of [subject, { ...subject, assignee: undefined }, legSubject()]) {
    const gh = assignableGate();
    gh.addIssue(E2E, { title: TITLE, labels: ['request'], assignees: ['bob'] });
    assert.equal((await file(gh, '42', draft)).decision, 'commented');
    const again = (await file(gh, '42', draft)).decision;
    assert.ok(again === 'already commented' || again === 'already filed', again);
    assert.deepEqual(assigneesOf(gh), ['bob']);
    assert.deepEqual(gh.writes, [`POST ${ISSUES}/1/comments`]);
    assert.deepEqual(checks(gh), []);
  }
});

test('a redo finds the request this run created without checking again', async () => {
  const gh = assignableGate();
  await file(gh, '42', subject);
  const redo = await file(gh, '42', subject);
  assert.equal(redo.decision, 'already filed');
  assert.deepEqual(checks(gh), [CHECK]);
});

test('later writes for a title reuse the request the first create assigned', async () => {
  const gh = assignableGate();
  const out = await fileAll(gh, '42', [subject, { ...subject, assignee: 'carol' }]);
  assert.deepEqual(out.map((f) => f.decision), ['created', 'already filed']);
  assert.deepEqual(assigneesOf(gh), ['alice']);
  assert.deepEqual(checks(gh), [CHECK]);
});

test('a subject assignee that is not a string is invalid input', async () => {
  const gh = new FakeGate();
  const filed = await file(gh, '42', { ...subject, assignee: 1 as unknown as string });
  assert.equal(filed.reason, 'invalid filing input: a subject assignee is not a string');
  assert.deepEqual([...gh.reads, ...gh.writes], []);
});

test('a requests file may name a one-line assignee', () => {
  const parse = (entry: Record<string, unknown>) =>
    parseRequestsFile(JSON.stringify(doc([{ ...plain('t'), ...entry }])), { runId: 500, runAttempt: 1, leg: false });
  for (const assignee of [undefined, 'alice']) {
    const parsed = parse({ assignee });
    assert.ok(parsed.ok);
    assert.equal(parsed.file.requests[0]?.assignee, assignee);
  }
  for (const assignee of [1, null, '', 'a\nb']) {
    assert.deepEqual(parse({ assignee }), { ok: false, problem: 'requests[0].assignee is not a non-empty line' });
  }
});

test('a journal replay answers the assignee check without a second fetch', async () => {
  const calls: string[] = [];
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    calls.push(`${init.method} ${pathname}`);
    if (pathname === CHECK) return new Response(null, { status: 404 });
    return Response.json({ number: 1, title: TITLE, state: 'open', labels: ['request'], assignees: [{ login: 'taco3064' }] });
  });
  const journal: JournalEntry[] = [];
  const pass = (budget: number) => {
    const { client, halted } = journaledClient({ token: async () => 't', journal, budget, persist: async () => {} });
    const ctx = loadContext(
      { open: [], runIssues: [], known: [] },
      { gh: client, repository: E2E, assignee: 'taco3064', run: { marker: runMarker('42'), since: SINCE } },
    );
    return Promise.race([fileSubject(ctx, subject), halted]);
  };
  // The check's 404 spends the only call, so the create waits for the next pass.
  assert.deepEqual(await pass(1), { halt: 'suspended' });
  const checked = calls.length;
  const filed = await pass(8);
  assert.ok('decision' in filed);
  assert.deepEqual([filed.decision, filed.notAssignable], ['created', 'alice']);
  assert.deepEqual(calls.slice(checked), [`POST ${ISSUES}`, `GET ${ISSUES}/1`]);
});

test('the filing job assigns the named login and logs one that cannot be assigned', async () => {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', doc([{ ...plain('one'), assignee: 'alice' }, { ...plain('two'), assignee: 'mallory' }]));
  hub.override.set(`GET /repos/${REPO}/assignees/alice`, () => new Response(null, { status: 204 }));
  hub.override.set(`GET /repos/${REPO}/assignees/mallory`, () => new Response(null, { status: 404 }));
  await handoff();
  await drain();
  assert.deepEqual(hub.issues.map((i) => i.assignees), [['alice'], ['taco3064']]);
  const decisions = logs().filter((l) => l.reason === 'filing-decision');
  assert.deepEqual(decisions.map((l) => [l.decision, l.notAssignable]), [['created', null], ['created', 'mallory']]);
});
