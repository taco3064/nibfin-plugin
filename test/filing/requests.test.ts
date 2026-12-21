import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { FilingClient } from '../../src/filing/client.ts';
import { fileRequests, filingClient, type Carry, type Filing } from '../../src/filing/index.ts';
import { MAX_ORIGIN_HOPS, MAX_TIMELINE_READS } from '../../src/filing/cover.ts';
import { cap, MAX_BODY, MAX_REASON, type Filed, type Legs, type Subject } from '../../src/filing/types.ts';
import { readBackProblems } from '../../src/filing/write.ts';
import { FakeGate, type FakeIssue } from './fake.ts';
import { E2E, file, fileAll, GH_NIBFIN, legMarker, legSubject, origin, runMarker, SINCE } from './helpers.ts';

const TITLE = 'Scenario failed: a';
const ISSUES = `/repos/${E2E}/issues`;
const subject = { title: TITLE, body: 'body text', comment: 'comment text' };
const request = { title: TITLE, labels: ['request'], assignees: ['taco3064'] };

beforeEach(() => mock.restoreAll());

const issueAt = (gh: FakeGate, index: number) => gh.repo(E2E)[index] as FakeIssue;
const legsOf = (draft: Subject) => draft.legs as Legs;
const reasonAt = (out: Filed[], index: number) => (out[index] as Filed).reason;

test('cap says how much of a long text it cut', () => {
  assert.equal(cap('short'), 'short');
  assert.equal(cap('x'.repeat(MAX_REASON + 2)), `${'x'.repeat(MAX_REASON)}\n… (truncated, 2 more characters)`);
});

test('invalid input fails every subject without a call', async () => {
  const gh = new FakeGate();
  const valid: Filing = {
    client: gh,
    repository: E2E,
    assignee: 'taco3064',
    run: { marker: runMarker('42'), since: SINCE },
    subjects: [legSubject()('42'), { title: 'b', body: 'b' }],
  };
  const withMarkers = (markers: Record<string, string>) => {
    const first = legSubject()('42');
    return { ...valid, subjects: [{ ...first, legs: { ...legsOf(first), markers } }, { title: 'b', body: 'b' }] };
  };
  const cases: [Filing, RegExp][] = [
    [{ ...valid, repository: 'nibfin-e2e' }, /repository/],
    [{ ...valid, repository: 'a/b/c' }, /repository/],
    [{ ...valid, assignee: '' }, /assignee/],
    [{ ...valid, run: { marker: 'plain', since: SINCE } }, /run marker/],
    [{ ...valid, run: { marker: '<!-- a\nb -->', since: SINCE } }, /run marker/],
    [{ ...valid, run: { marker: '<!-- a', since: SINCE } }, /run marker/],
    [{ ...valid, run: { marker: '<!-->', since: SINCE } }, /run marker/],
    [{ ...valid, run: { marker: runMarker('42'), since: 'yesterday' } }, /run start/],
    [withMarkers({}), /leg marker/],
    [withMarkers({ linux: 'plain' }), /leg marker/],
  ];
  for (const [filing, why] of cases) {
    const out = await fileRequests(filing);
    assert.deepEqual(out.map((f) => [f.title, f.decision]), [[TITLE, 'failed'], ['b', 'failed']]);
    assert.match(reasonAt(out, 0), /^invalid filing input: /);
    assert.match(reasonAt(out, 0), why);
  }
  assert.deepEqual([...gh.reads, ...gh.writes], []);
});

test('a failed context read fails every subject', async () => {
  const gh = new FakeGate();
  gh.deny.set(`GET ${ISSUES}`, 500);
  const out = await fileAll(gh, '42', [subject, { title: 'b', body: 'b' }]);
  assert.deepEqual(out.map((f) => f.decision), ['failed', 'failed']);
  assert.equal(reasonAt(out, 1), `GitHub GET ${ISSUES} returned 500`);
  assert.deepEqual(gh.writes, []);
});

test('subjects are filed in order and answered in input order', async () => {
  const gh = new FakeGate();
  const out = await fileAll(gh, '42', [{ title: 'one', body: '1' }, { title: 'two', body: '2' }, { title: 'one', body: '3' }]);
  assert.deepEqual(out.map((f) => [f.title, f.decision, f.number]), [
    ['one', 'created', 1],
    ['two', 'created', 2],
    ['one', 'already filed', 1],
  ]);
});

test('a leg subject without the text for its missing legs fails, naming the platforms', async () => {
  const draft = legSubject(TITLE, ['linux', 'macos'])('42');
  legsOf(draft).texts = legsOf(draft).texts?.filter((t) => t.platforms.length === 1);
  for (const gh of [new FakeGate(), covered()]) {
    const f = await file(gh, '42', draft);
    assert.equal(f.decision, 'failed');
    assert.equal(f.reason, 'no leg text for linux, macos');
    assert.deepEqual(gh.writes, []);
  }
});

test('only the legs this run has not marked are written', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { ...request, state: 'closed', body: `${runMarker('42')}\nx\n\n${legMarker('42', 'linux')}` });
  const f = await file(gh, '42', legSubject(TITLE, ['linux', 'macos']));
  assert.equal(f.decision, 'created');
  assert.equal(f.reason, 'this run\'s #1 is closed; no open request with this title; filed macos');
  assert.equal(issueAt(gh, 1).body, `${runMarker('42')}\noccurrences on macos\n\n${legMarker('42', 'macos')}`);
  const again = await file(gh, '42', legSubject(TITLE, ['linux', 'macos']));
  assert.equal(again.decision, 'already filed');
});

test('a long body is capped and keeps its leg markers; pull requests are not requests', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { ...request, pull_request: true, body: runMarker('42') });
  const draft = legSubject()('42');
  legsOf(draft).texts = [{ platforms: ['linux'], text: 'x'.repeat(MAX_BODY) }];
  const f = await file(gh, '42', draft);
  assert.equal(f.number, 2);
  const body = issueAt(gh, 1).body;
  assert.ok(body.endsWith(`x\n\n… (truncated)\n\n${legMarker('42', 'linux')}`));
  assert.equal(body.indexOf('\n\n… (truncated)'), MAX_BODY);
});

/** A closed earlier request (#1) and an open `scope` Issue (#2) with it as Origin. */
function covered(): FakeGate {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: TITLE, state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: origin(E2E, 1) });
  return gh;
}

test('a covering Issue that cannot be read for comments leads to a new request', async () => {
  const gh = covered();
  gh.deny.set(`GET ${ISSUES}/2/comments`, 403);
  const f = await file(gh, '42', legSubject());
  assert.equal(f.decision, 'created');
  assert.match(f.reason, /the comments of covering taco3064\/nibfin-e2e#2 could not be read/);
});

test('a covered redo reports a covering Issue closed since, and fails one that lost its label', async () => {
  const gh = covered();
  await file(gh, '42', legSubject());
  const lookup = issueAt(gh, 1);
  gh.afterRead = (path) => {
    if (path.includes('/issues/2/comments')) lookup.state = 'closed';
  };
  const closed = await file(gh, '42', legSubject());
  assert.equal(closed.decision, 'already commented');
  assert.match(closed.reason, /#2 \(scope\), which is closed/);

  lookup.state = 'open';
  gh.afterRead = (path) => {
    if (path.includes('/issues/2/comments')) lookup.labels = [];
  };
  const unlabelled = await file(gh, '42', legSubject());
  assert.equal(unlabelled.decision, 'failed');
  assert.match(unlabelled.reason, /after "already commented": label scope or request is missing/);
});

test('a covering comment that cannot be read back is a failed decision', async () => {
  const gh = covered();
  gh.afterWrite = () => {
    issueAt(gh, 1).comments = [];
    issueAt(gh, 1).labels = [];
  };
  const f = await file(gh, '42', legSubject());
  assert.equal(f.decision, 'failed');
  assert.match(f.reason, /label scope or request is missing; no comment carries the run marker; no comment carries the leg marker of linux/);
});

test('covers of equal rank are ordered by repository and number', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: TITLE, state: 'closed', labels: ['request'] });
  for (const repo of [GH_NIBFIN, 'taco3064/core']) {
    gh.addIssue(repo, { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
    gh.addIssue(repo, { title: 'Fix too', labels: ['scope'], body: origin(E2E, 1) });
  }
  assert.equal((await file(gh, '42', legSubject())).url, 'https://github.com/taco3064/core/issues/1');
});

test('the Origin walk stops at its link and timeline-read bounds and says so', async () => {
  const long = new FakeGate();
  long.addIssue(E2E, { title: TITLE, state: 'closed', labels: ['request'] });
  for (let n = 1; n <= MAX_ORIGIN_HOPS + 1; n += 1) {
    long.addIssue(E2E, { title: `link ${n}`, state: 'closed', body: origin(E2E, n) });
  }
  const deep = await file(long, '42', legSubject());
  assert.equal(deep.decision, 'created');
  assert.match(deep.reason, new RegExp(`Origin chains were not followed past ${MAX_ORIGIN_HOPS} links`));

  const wide = new FakeGate();
  for (let n = 0; n <= MAX_TIMELINE_READS; n += 1) wide.addIssue(E2E, { title: TITLE, state: 'closed', labels: ['request'] });
  const many = await file(wide, '42', legSubject());
  assert.equal(many.decision, 'created');
  assert.match(many.reason, new RegExp(`stopped after ${MAX_TIMELINE_READS} timeline reads`));
  assert.equal(wide.reads.filter((r) => r.includes('/timeline')).length, MAX_TIMELINE_READS);
});

type Fault = 'no effect' | 'lost answer';

/**
 * The real client in front of the fake, through a mocked `fetch`. `faults` are taken in turn by
 * the writes: one either never reaches GitHub or takes effect and loses its answer.
 */
function throughClient(gh: FakeGate, faults: (Fault | undefined)[]) {
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    const method = init.method as string;
    const fault = method === 'POST' ? faults.shift() : undefined;
    if (fault === 'no effect') return Response.json({}, { status: 502 });
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    try {
      const { data } = await gh.rest(method, pathname + search, body);
      if (fault === 'lost answer') throw new TypeError('fetch failed');
      return Response.json(data);
    } catch (error) {
      if (error instanceof TypeError) throw error;
      return Response.json({}, { status: 500 });
    }
  });
  return filingClient('token');
}

const thisRuns = { ...request, body: `${runMarker('42')}\nearlier\n\n${legMarker('42', 'linux')}` };

test('a create that had no effect is resent although this run’s closed Issue has the title', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { ...thisRuns, state: 'closed' });
  const f = await file(throughClient(gh, ['no effect']), '42', legSubject(TITLE, ['linux', 'macos']));
  assert.equal(f.decision, 'created');
  assert.equal(f.number, 2);
  assert.match(f.reason, /this run's #1 is closed/);
  assert.equal(issueAt(gh, 1).state, 'open');
});

test('a create that had no effect is resent after the commented request closed meanwhile', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { ...thisRuns, state: 'closed' });
  gh.addIssue(E2E, request);
  gh.afterWrite = (_, path) => {
    if (path.endsWith('/issues/2/comments')) issueAt(gh, 1).state = 'closed';
  };
  const client = throughClient(gh, [undefined, 'no effect']);
  const f = await file(client, '42', legSubject(TITLE, ['linux', 'macos']));
  assert.equal(f.decision, 'created');
  assert.equal(f.number, 3);
  assert.match(f.reason, /#2 was closed while this run commented/);
});

test('an Issue known before the write is never taken for it, though it carries the run marker', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, request);
  gh.addIssue(E2E, thisRuns);
  gh.afterWrite = (_, path) => {
    if (path.endsWith('/issues/1/comments')) for (const issue of gh.repo(E2E)) issue.state = 'closed';
  };
  const f = await file(throughClient(gh, [undefined, 'no effect']), '42', subject);
  assert.equal(f.decision, 'created');
  assert.equal(f.number, 3);
});

test('an Issue created earlier in the invocation is never taken for a later create', async () => {
  const gh = new FakeGate();
  let comments = 0;
  gh.afterWrite = (_, path) => {
    if (path.endsWith('/comments') && (comments += 1) === 1) issueAt(gh, 0).state = 'closed';
  };
  const client = throughClient(gh, [undefined, undefined, 'no effect']);
  const out = await fileAll(client, '42', [legSubject(), legSubject()]);
  assert.deepEqual(out.map((f) => [f.decision, f.number]), [['created', 1], ['created', 2]]);
});

test('a create whose answer is lost is not resent, even when its label was dropped', async () => {
  for (const dropOnCreate of [undefined, { labels: true }]) {
    const gh = new FakeGate();
    gh.dropOnCreate = dropOnCreate;
    gh.addIssue(E2E, { title: TITLE, pull_request: true, body: runMarker('42') });
    const f = await file(throughClient(gh, ['lost answer']), '42', subject);
    assert.equal(f.decision, dropOnCreate ? 'failed' : 'created');
    assert.equal(f.number, 2);
    assert.deepEqual(gh.writes, [`POST ${ISSUES}`]);
  }
});

test('a comment whose answer is lost is not resent, and one without effect is', async () => {
  for (const fault of ['lost answer', 'no effect'] as const) {
    for (const draft of [subject, legSubject()]) {
      const gh = new FakeGate();
      gh.addIssue(E2E, request).comments.push({ body: runMarker('41'), updated_at: gh.now() });
      const f = await file(throughClient(gh, [fault]), '42', draft);
      assert.equal(f.decision, 'commented');
      assert.equal(issueAt(gh, 0).comments.length, 2);
      assert.deepEqual(gh.writes, [`POST ${ISSUES}/1/comments`]);
    }
  }
});

test('a covering comment whose answer is lost is not resent', async () => {
  const gh = covered();
  const f = await file(throughClient(gh, ['lost answer']), '42', legSubject());
  assert.equal(f.decision, 'commented');
  assert.equal(issueAt(gh, 1).comments.length, 1);
});

test('a write is not resent when the read before the resend fails', async () => {
  const gh = new FakeGate();
  gh.afterRead = (path) => {
    if (path.includes('state=all&since')) gh.deny.set(`GET ${ISSUES}`, 500);
  };
  const f = await file(throughClient(gh, ['no effect']), '42', subject);
  assert.equal(f.decision, 'failed');
  assert.equal(f.reason, `GitHub POST ${ISSUES} returned 502`);
  assert.deepEqual(gh.writes, []);
});

test('no subjects means no decisions', async () => {
  assert.deepEqual(await fileAll(new FakeGate(), '42', []), []);
});

test('a read-back names everything it found wrong', () => {
  const issue = { number: 1, title: 'other', html_url: '', state: 'closed' };
  assert.deepEqual(readBackProblems(issue, TITLE, 'taco3064'), [
    'title is "other"',
    'state is closed',
    'label request is missing',
    'taco3064 is not assigned',
  ]);
  const good = { ...issue, title: TITLE, state: 'open', labels: [{}, 'request'], assignees: [{ login: 'taco3064' }] };
  assert.deepEqual(readBackProblems(good, TITLE, 'taco3064'), []);
});

test('this run\'s closed Issue stays the filing, and its open one is read back', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { ...thisRuns, state: 'closed' });
  const closed = await file(gh, '42', subject);
  assert.equal(closed.decision, 'already filed');
  assert.equal(closed.reason, 'this run filed this subject on #1, which is closed');
  const leg = await file(gh, '42', legSubject());
  assert.equal(leg.reason, 'this run filed every leg (linux) on #1, which is closed');
  issueAt(gh, 0).state = 'open';
  const open = await file(gh, '42', legSubject());
  assert.equal(open.decision, 'already filed');
  assert.equal(open.reason, 'this run filed every leg (linux) on #1');
});

test('missing bodies are read as empty, and a subject without a comment comments its body', async () => {
  const none = null as unknown as string;
  const gh = new FakeGate();
  const open = gh.addIssue(E2E, { ...request, body: none });
  open.comments.push({ body: none, updated_at: gh.now() });
  const f = await file(throughClient(gh, ['no effect']), '42', { title: TITLE, body: 'only body' });
  assert.equal(f.decision, 'commented');
  assert.equal(open.comments[1]?.body, `${runMarker('42')}\nonly body`);

  const cover = covered();
  issueAt(cover, 1).comments.push({ body: none, updated_at: cover.now() });
  assert.equal((await file(cover, '42', legSubject())).number, 2);
});

/** The fake, with the given events as every timeline. */
const withTimeline = (gh: FakeGate, events: unknown[]): FilingClient => ({
  rest: (method, path, body) => gh.rest(method, path, body),
  list: async <T>(path: string) => (path.includes('/timeline') ? (events as T[]) : gh.list<T>(path)),
});

test('timeline events that do not name a usable Origin child are skipped, and a child counts once', async () => {
  const gh = covered();
  const repository = { full_name: E2E, private: false, owner: { login: 'taco3064' } };
  const child = { number: 2, title: 'Fix a', state: 'open', labels: ['scope'], body: origin(E2E, 1), repository };
  const crossed = (issue: unknown, type = 'issue') => ({ event: 'cross-referenced', source: { type, issue } });
  const f = await file(withTimeline(gh, [
    { event: 'commented' },
    { event: 'cross-referenced' },
    crossed(child, 'commit'),
    crossed(undefined),
    crossed({ ...child, pull_request: {} }),
    crossed({ ...child, repository: undefined }),
    crossed({ ...child, repository: { private: false } }),
    crossed({ ...child, repository: { private: false, owner: { login: 'taco3064' } } }),
    crossed({ ...child, number: 0 }),
    crossed({ ...child, body: null }),
    crossed(child),
    crossed(child),
  ]), '42', legSubject());
  assert.equal(f.number, 2);
  assert.deepEqual(gh.writes, [`POST ${ISSUES}/2/comments`]);
});

test('a thrown value that is not an Error is still reported', async () => {
  const gh = covered();
  const client: FilingClient = {
    rest: async () => {
      throw 'refused';
    },
    list: async <T>(path: string) => {
      if (path.includes('/timeline')) throw 'unread';
      return gh.list<T>(path);
    },
  };
  const f = await file(client, '42', legSubject());
  assert.equal(f.decision, 'failed');
  assert.equal(f.reason, 'refused');
  const unread = await file({ ...client, rest: (method, path, body) => gh.rest(method, path, body) }, '42', legSubject());
  assert.match(unread.reason, /could not be read \(taco3064\/nibfin-e2e#1: unread\)/);
  const context = await file({ ...client, list: client.rest as never }, '42', subject);
  assert.equal(context.reason, 'refused');
});

test('extra labels go on a new request and are read back; without them the create is unchanged', async () => {
  const sent: unknown[] = [];
  const spy = (gh: FakeGate): FilingClient => ({
    rest: (method, path, body) => {
      if (method === 'POST') sent.push((body as { labels?: unknown }).labels);
      return gh.rest(method, path, body);
    },
    list: (path) => gh.list(path),
  });
  const gh = new FakeGate();
  assert.equal((await file(spy(gh), '42', subject)).decision, 'created');
  const labelled = new FakeGate();
  assert.equal((await file(spy(labelled), '42', { ...subject, labels: ['pause', 'help wanted'] })).decision, 'created');
  assert.deepEqual(sent, [['request'], ['request', 'pause', 'help wanted']]);

  const dropping = new FakeGate();
  dropping.dropOnCreate = { labels: true };
  const f = await file(dropping, '42', { ...subject, labels: ['pause'] });
  assert.equal(f.decision, 'failed');
  assert.equal(f.reason, 'read-back after "created": label request is missing; label pause is missing');
});

test('a reused request needs no extra label', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, request);
  const labelled = { ...subject, labels: ['pause'] };
  assert.equal((await file(gh, '42', labelled)).decision, 'commented');
  assert.equal((await file(gh, '42', labelled)).decision, 'already commented');
  const filed = new FakeGate();
  filed.addIssue(E2E, { ...request, body: `${runMarker('42')}\nbody` });
  assert.equal((await file(filed, '42', labelled)).decision, 'already filed');
  assert.deepEqual(issueAt(filed, 0).labels, ['request']);
});

test('extra labels also go on a request filed for legs', async () => {
  const gh = new FakeGate();
  const drafted = (id: string): Subject => ({ ...legSubject('Job failed: a')(id), labels: ['pause'] });
  assert.equal((await file(gh, '42', drafted)).decision, 'created');
  assert.deepEqual(issueAt(gh, 0).labels, ['request', 'pause']);
});

test('an unusable extra label fails every subject without a call', async () => {
  for (const label of ['', 'request', 'a,b', 'x'.repeat(51), 'line\nbreak']) {
    const gh = new FakeGate();
    const out = await fileRequests({
      client: gh,
      repository: E2E,
      assignee: 'taco3064',
      run: { marker: runMarker('42'), since: SINCE },
      subjects: [subject, { ...subject, title: 'other', labels: ['pause', label] }],
    });
    assert.deepEqual(out.map((f) => f.reason), Array(2).fill('invalid filing input: an extra label is unusable'));
    assert.deepEqual([gh.reads, gh.writes], [[], []]);
  }
});

/** Files successive batches of run `id` that share one carry. */
function batches(gh: FakeGate) {
  const carry: Carry = { records: [] };
  return async (id: string, draft: (id: string) => Subject) =>
    (await fileRequests({
      client: gh,
      repository: E2E,
      assignee: 'taco3064',
      run: { marker: runMarker(id), since: SINCE },
      subjects: [draft(id)],
      carry,
    }))[0] as Filed;
}

test('a carry brings every Issue earlier batches wrote to into a later one that lists none of them', async () => {
  const gh = new FakeGate();
  const send = batches(gh);
  await send('42', legSubject(TITLE, ['linux']));
  issueAt(gh, 0).state = 'closed';
  gh.unlisted.add(`${E2E}#1`);
  const second = await send('42', legSubject(TITLE, ['linux', 'windows']));
  assert.match(second.reason, /^this run's #1 is closed; no open request with this title; filed windows$/);
  gh.unlisted.add(`${E2E}#2`);
  const third = await send('42', legSubject(TITLE, ['linux', 'windows', 'macos']));
  assert.deepEqual([third.decision, third.number, third.reason], ['commented', 2, 'reused open request #2 for macos']);
  const fourth = await send('42', legSubject(TITLE, ['linux', 'windows', 'macos']));
  assert.deepEqual([fourth.decision, fourth.number], ['already filed', 2]);
  assert.equal(gh.repo(E2E).length, 2);
});

test('a request an earlier batch created joins the listed earlier requests of a covering lookup', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { ...request, state: 'closed', updated_at: '2026-11-26T09:00:00Z' });
  const send = batches(gh);
  await send('42', legSubject(TITLE, ['linux']));
  issueAt(gh, 1).state = 'closed';
  gh.unlisted.add(`${E2E}#2`);
  gh.addIssue(E2E, { title: 'Scoped work', labels: ['scope'], body: origin(E2E, 2) });
  const out = await send('42', legSubject(TITLE, ['windows']));
  assert.deepEqual([out.decision, out.number], ['commented', 3]);
  assert.match(out.reason, /earlier request #2/);
});

test('a carry counts only under the run marker its writes carry', async () => {
  const gh = new FakeGate();
  const send = batches(gh);
  await send('42', () => subject);
  gh.unlisted.add(`${E2E}#1`);
  const reads = gh.reads.length;
  assert.equal((await send('43', () => subject)).decision, 'created');
  assert.ok(!gh.reads.slice(reads).includes(`${ISSUES}/1`));
});
