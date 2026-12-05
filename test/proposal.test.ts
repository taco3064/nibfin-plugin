import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FilingClient } from '../src/filing/client.ts';
import { eventTime, proposalUpdated, readState, stateBlock, withState } from '../src/proposal/index.ts';
import { FakeGate } from './filing/fake.ts';
import { E2E } from './filing/helpers.ts';

const TITLE = 'Proposal updated';
const marker = (id: string) => `<!-- nibfin-plus:notion-event ${id} -->`;

const handle = (client: FilingClient, id: string, timestamp: string) =>
  proposalUpdated({
    client,
    repository: E2E,
    assignee: 'taco3064',
    event: { id, pageId: 'page-1', blockIds: ['b1', 'b2'], timestamp },
  });

const state = (earliest: string, latest = earliest, previous = 'none recorded') => ({ earliest, latest, previous });

test('event times are validated and normalized to UTC', () => {
  assert.equal(eventTime('2026-11-27T08:00:00+08:00'), '2026-11-27T00:00:00.000Z');
  assert.equal(eventTime('2026-11-27T08:00Z'), '2026-11-27T08:00:00.000Z');
  for (const bad of ['yesterday', '2026-11-27', '2026-11-27T08:00:00', '2026-13-27T08:00:00Z']) {
    assert.equal(eventTime(bad), undefined, bad);
  }
});

test('an unreadable state marker is treated as none', () => {
  for (const json of ['{not json}', '{"earliest":1,"latest":"b","previous":"c"}', '{"earliest":"a","latest":"b"}']) {
    assert.equal(readState(`<!-- nibfin-e2e:proposal-updated ${json} -->`), undefined, json);
  }
});

test('the state block is appended to a body without one', () => {
  const next = state('2026-11-27T01:00:00.000Z');
  assert.equal(withState('Text.\n\n', next), `Text.\n\n${stateBlock(next)}`);
});

test('the first update creates the request; previous comes from the last closed one with a marker', async () => {
  const gh = new FakeGate();
  const closed = (updated_at: string, body: string, extra: { pull_request?: boolean; title?: string } = {}) =>
    gh.addIssue(E2E, { title: TITLE, state: 'closed', labels: ['request'], body, updated_at, ...extra });
  // Listed by update time, not by number: the first of these two was updated last.
  closed('2026-11-22T00:00:00Z', stateBlock(state('2026-11-20T00:00:00.000Z', '2026-11-21T00:00:00.000Z')));
  closed('2026-11-19T00:00:00Z', stateBlock(state('2026-11-18T00:00:00.000Z')));
  closed('2026-11-25T00:00:00Z', 'hand-made, no marker');
  closed('2026-11-26T00:00:00Z', stateBlock(state('2026-11-26T00:00:00.000Z')), { pull_request: true });
  closed('2026-11-26T00:00:00Z', stateBlock(state('2026-11-26T00:00:00.000Z')), { title: `${TITLE}: R3.55` });
  const filed = await handle(gh, 'e1', '2026-11-27T01:00:00.000Z');
  assert.equal(filed.decision, 'created');
  const created = gh.repo(E2E).at(-1);
  assert.deepEqual([created?.title, created?.labels, created?.assignees], [TITLE, ['request'], ['taco3064']]);
  assert.deepEqual(
    readState(created?.body ?? ''),
    state('2026-11-27T01:00:00.000Z', '2026-11-27T01:00:00.000Z', '2026-11-21T00:00:00.000Z'),
  );
  const body = created?.body ?? '';
  assert.ok(body.startsWith(`${marker('e1')}\nThe Nibfin Proposal changed.`));
  assert.match(body, /- Previous handled update: 2026-11-21T00:00:00.000Z/);
  assert.match(body, /Notion's version history \(kept 7 days on the Free plan\)/);
  assert.match(body, /gets its `coverage-map\.json` entry in this repository.*\(Proposal R8\.15\)/);
  assert.match(body, /## First event\n\nEvent time: 2026-11-27T01:00:00.000Z\nNotion event: e1\n/);
  assert.match(body, /```text\npage-1\nb1\nb2\n```/);
});

test('without any earlier request, previous is none recorded', async () => {
  const gh = new FakeGate();
  await handle(gh, 'e1', '2026-11-27T01:00:00.000Z');
  assert.equal(readState(gh.repo(E2E)[0]?.body ?? '')?.previous, 'none recorded');
});

test('the closed requests are read page by page until one has a state block', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, {
    title: TITLE,
    state: 'closed',
    labels: ['request'],
    body: stateBlock(state('2026-11-01T00:00:00.000Z')),
    updated_at: '2026-11-01T00:00:00Z',
  });
  for (let i = 0; i < 100; i += 1) gh.addIssue(E2E, { title: 'Other', state: 'closed', labels: ['request'] });
  await handle(gh, 'e1', '2026-11-27T01:00:00.000Z');
  assert.equal(readState(gh.repo(E2E).at(-1)?.body ?? '')?.previous, '2026-11-01T00:00:00.000Z');
  assert.equal(gh.reads.filter((path) => path.includes('state=closed')).length, 2);
});

test('a closed listing that is not a list fails without a write', async () => {
  const gh = new FakeGate();
  const client: FilingClient = {
    list: (path) => gh.list(path),
    rest: async <T>() => ({ status: 200, data: null as T }),
  };
  const filed = await handle(client, 'e1', '2026-11-27T01:00:00.000Z');
  assert.deepEqual(filed, { title: TITLE, decision: 'failed', reason: 'GitHub GET closed requests: expected a list' });
});

test('a failure that is not an Error is reported as text', async () => {
  const client: FilingClient = {
    list: () => Promise.reject('no list'),
    rest: () => Promise.reject('no call'),
  };
  assert.equal((await handle(client, 'e1', '2026-11-27T01:00:00.000Z')).reason, 'no list');
});

test('a follow-up event comments and widens the times, keeping previous and the rest of the body', async () => {
  const gh = new FakeGate();
  await handle(gh, 'e1', '2026-11-27T05:00:00.000Z');
  const issue = gh.repo(E2E)[0];
  assert.ok(issue);
  issue.body = `${issue.body}\n\nA note a person added.`;
  const later = await handle(gh, 'e2', '2026-11-27T07:00:00.000Z');
  assert.deepEqual([later.decision, later.reason], ['commented', 'reused open request #1; times updated']);
  await handle(gh, 'e3', '2026-11-27T03:00:00.000Z');
  const between = await handle(gh, 'e4', '2026-11-27T04:00:00.000Z');
  assert.equal(between.reason, 'reused open request #1');
  assert.deepEqual(readState(issue.body), state('2026-11-27T03:00:00.000Z', '2026-11-27T07:00:00.000Z'));
  assert.match(issue.body, /A note a person added\./);
  assert.equal(issue.comments.length, 3);
  assert.ok(issue.comments[0]?.body.startsWith(
    `${marker('e2')}\n## Another event\n\nEvent time: 2026-11-27T07:00:00.000Z\nNotion event: e2\n`,
  ));
  assert.equal(gh.repo(E2E).length, 1);
});

test('an open request e2e wrote has its state block widened', async () => {
  const gh = new FakeGate();
  const block = stateBlock(state('2026-11-27T02:00:00.000Z', '2026-11-27T02:00:00.000Z', '2026-11-20T00:00:00.000Z'));
  const issue = gh.addIssue(E2E, {
    title: TITLE,
    labels: ['request'],
    assignees: ['taco3064'],
    body: `<!-- nibfin-e2e:run 7 -->\nBefore.\n\n${block}\n\nAfter.`,
  });
  const filed = await handle(gh, 'e1', '2026-11-27T06:00:00.000Z');
  assert.equal(filed.decision, 'commented');
  const next = state('2026-11-27T02:00:00.000Z', '2026-11-27T06:00:00.000Z', '2026-11-20T00:00:00.000Z');
  assert.equal(issue.body, `<!-- nibfin-e2e:run 7 -->\nBefore.\n\n${stateBlock(next)}\n\nAfter.`);
});

test('a second handling after a crash before the PATCH skips the comment and converges the times', async () => {
  const gh = new FakeGate();
  await handle(gh, 'e1', '2026-11-27T05:00:00.000Z');
  gh.crash = { at: `PATCH /repos/${E2E}/issues/1` };
  assert.equal((await handle(gh, 'e2', '2026-11-27T06:00:00.000Z')).decision, 'failed');
  const issue = gh.repo(E2E)[0];
  assert.equal(issue?.comments.length, 1);
  assert.equal(readState(issue?.body ?? '')?.latest, '2026-11-27T05:00:00.000Z');
  const again = await handle(gh, 'e2', '2026-11-27T06:00:00.000Z');
  assert.equal(again.decision, 'already commented');
  assert.equal(issue?.comments.length, 1);
  assert.equal(readState(issue?.body ?? '')?.latest, '2026-11-27T06:00:00.000Z');
  // A second handling of the event that created the request writes nothing.
  const before = gh.writes.length;
  assert.equal((await handle(gh, 'e1', '2026-11-27T05:00:00.000Z')).decision, 'already filed');
  assert.equal(gh.writes.length, before);
});

test('after a crash between the comment and the PATCH, the next event widens with its own time only', async () => {
  const gh = new FakeGate();
  await handle(gh, 'e1', '2026-11-27T05:00:00.000Z');
  gh.crash = { at: `PATCH /repos/${E2E}/issues/1` };
  await handle(gh, 'e2', '2026-11-27T09:00:00.000Z');
  await handle(gh, 'e3', '2026-11-27T06:00:00.000Z');
  assert.deepEqual(
    readState(gh.repo(E2E)[0]?.body ?? ''),
    state('2026-11-27T05:00:00.000Z', '2026-11-27T06:00:00.000Z'),
  );
});

test('a request closed meanwhile is replaced by a new one', async () => {
  const gh = new FakeGate();
  await handle(gh, 'e1', '2026-11-27T05:00:00.000Z');
  const first = gh.repo(E2E)[0];
  assert.ok(first);
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path.endsWith('/comments')) first.state = 'closed';
  };
  const filed = await handle(gh, 'e2', '2026-11-27T06:00:00.000Z');
  assert.deepEqual([filed.decision, filed.number], ['created', 2]);
  assert.deepEqual(
    readState(gh.repo(E2E)[1]?.body ?? ''),
    state('2026-11-27T06:00:00.000Z', '2026-11-27T06:00:00.000Z', '2026-11-27T05:00:00.000Z'),
  );
});

test('a read-back that finds the label or assignee missing fails', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: TITLE, labels: ['request'] });
  const reused = await handle(gh, 'e1', '2026-11-27T05:00:00.000Z');
  assert.deepEqual(
    [reused.decision, reused.number, reused.reason],
    ['failed', 1, 'read-back after "commented": taco3064 is not assigned'],
  );
  const empty = new FakeGate();
  empty.dropOnCreate = { labels: true };
  const created = await handle(empty, 'e1', '2026-11-27T05:00:00.000Z');
  assert.deepEqual([created.decision, created.reason], ['failed', 'read-back after "created": label request is missing']);
});

test('requests that GitHub returns without a body are read as empty', async () => {
  const gh = new FakeGate();
  const empty = null as unknown as string;
  gh.addIssue(E2E, { title: TITLE, state: 'closed', labels: ['request'], body: empty });
  await handle(gh, 'e1', '2026-11-27T05:00:00.000Z');
  assert.equal(readState(gh.repo(E2E)[1]?.body ?? '')?.previous, 'none recorded');
  const bare = new FakeGate();
  const open = bare.addIssue(E2E, { title: TITLE, labels: ['request'], assignees: ['taco3064'], body: empty });
  assert.equal((await handle(bare, 'e1', '2026-11-27T05:00:00.000Z')).decision, 'commented');
  assert.equal(open.body, `\n\n${stateBlock(state('2026-11-27T05:00:00.000Z'))}`);
});
