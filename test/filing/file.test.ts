/*
 * The cases of `test/gate/file.test.ts` of taco3064/nibfin-e2e at commit
 * 39f3cdde49963f1ac0fcad879abe02b66c21686f, run through `fileRequests`.
 */
import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { filingContext, loadContext, readShared, saveContext, type SavedContext } from '../../src/filing/context.ts';
import { fileSubject } from '../../src/filing/file.ts';
import { fence } from '../../src/filing/index.ts';
import type { SharedReads, Subject } from '../../src/filing/types.ts';
import { FakeGate } from './fake.ts';
import { E2E, file, GH_NIBFIN, legMarker, legSubject, origin, runMarker, SINCE } from './helpers.ts';

const subject = { title: 'Scenario failed: a', body: 'body text', comment: 'comment text' };

test('fence is longer than any backtick run inside', () => {
  equal(fence('plain'), '```text\nplain\n```');
  equal(fence('a ```` b'), '`````text\na ```` b\n`````');
});

test('creates the request with label and Owner assignee in one call and reads it back', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['other'] });
  const f = await file(gh, '42', subject);
  equal(f.decision, 'created');
  equal(f.number, 3);
  deepEqual(gh.writes, ['POST /repos/taco3064/nibfin-e2e/issues']);
  const issue = gh.repo(E2E)[2];
  deepEqual([issue?.labels, issue?.assignees], [['request'], ['taco3064']]);
  equal(issue?.body, '<!-- nibfin-e2e:run 42 -->\nbody text');
});

test('reuses the lowest-numbered open request with the same title by one comment per run', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  const first = await file(gh, '42', subject);
  equal(first.decision, 'commented');
  equal(first.number, 1);
  equal(gh.repo(E2E)[0]?.comments[0]?.body, '<!-- nibfin-e2e:run 42 -->\ncomment text');
  // A re-run attempt of the same run finds its comment since the run start.
  const again = await file(gh, '42', subject);
  equal(again.decision, 'already commented');
  equal(gh.repo(E2E)[0]?.comments.length, 1);
  match(gh.reads.find((r) => r.includes('/comments')) ?? '', /since=2026-11-27T09%3A00%3A00Z/);
  // A later run comments again.
  equal((await file(gh, '43', subject)).decision, 'commented');
  equal(gh.repo(E2E)[0]?.comments.length, 2);
});

test('a redo after a crash before read-back recognizes its own request', async () => {
  const gh = new FakeGate();
  gh.crash = { at: 'GET /repos/taco3064/nibfin-e2e/issues/1' };
  const crashed = await file(gh, '42', subject);
  equal(crashed.decision, 'failed');
  match(crashed.reason, /simulated crash/);
  const redo = await file(gh, '42', subject);
  equal(redo.decision, 'already filed');
  equal(gh.repo(E2E).length, 1);
  equal(gh.repo(E2E)[0]?.comments.length, 0);
});

test('a request closed while this run commented is replaced by a new one', async () => {
  const gh = new FakeGate();
  const open = gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path.endsWith('/issues/1/comments')) open.state = 'closed';
  };
  const f = await file(gh, '42', subject);
  equal(f.decision, 'created');
  equal(f.number, 2);
  match(f.reason, /#1 was closed/);
});

test('a read-back mismatch is a failed decision, never a silent success', async () => {
  for (const drop of [{ labels: true }, { assignees: true }]) {
    const gh = new FakeGate();
    gh.dropOnCreate = drop;
    const f = await file(gh, '42', subject);
    equal(f.decision, 'failed');
    match(f.reason, drop.labels ? /label request is missing/ : /taco3064 is not assigned/);
  }
});

const timelineReads = (gh: FakeGate) => gh.reads.filter((r) => r.includes('/timeline'));

/** A closed earlier request for `Scenario failed: a` (#1) and an open `scope` Issue (#2) with it as Origin. */
function scopeCovering(): FakeGate {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: `Some text\n${origin(E2E, 1)}\n` });
  return gh;
}

test('comments on an open scope Issue whose Origin is an earlier closed request instead of filing (R8.20)', async () => {
  const gh = scopeCovering();
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'commented');
  equal(f.number, 2);
  equal(f.url, 'https://github.com/taco3064/nibfin-e2e/issues/2');
  match(f.reason, /commented on taco3064\/nibfin-e2e#2 \(scope\)/);
  match(f.reason, /taco3064\/nibfin-e2e#1 → taco3064\/nibfin-e2e#2/);
  match(f.reason, /earlier request #1/);
  deepEqual(gh.writes, ['POST /repos/taco3064/nibfin-e2e/issues/2/comments']);
  const body = gh.repo(E2E)[1]?.comments[0]?.body ?? '';
  match(body, /^<!-- nibfin-e2e:run 42 -->\n/);
  match(body, /instead of filing `Scenario failed: a` again\.\n\n/);
  doesNotMatch(body, /Proposal R/);
  match(body, /occurrences on linux/);
  match(body, /<!-- nibfin-e2e:run 42 leg linux -->$/);
  equal(gh.repo(E2E).length, 2);
});

test('follows a two-step Origin chain through a closed duplicate request', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Same as #1', state: 'closed', labels: ['request'], body: origin(E2E, 1) });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: origin(E2E, 2) });
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'commented');
  equal(f.number, 3);
  match(f.reason, /#1 → taco3064\/nibfin-e2e#2 → taco3064\/nibfin-e2e#3/);
  equal(gh.repo(E2E).length, 3);
});

test('a covering Issue in another repository of the Owner counts, and nibfin-e2e comes first', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(GH_NIBFIN, { title: 'Fix a there', labels: ['request'], body: origin(E2E, 1) });
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'commented');
  equal(f.url, 'https://github.com/taco3064/gh-nibfin/issues/1');
  match(f.reason, /taco3064\/gh-nibfin#1 \(request\)/);
  deepEqual(gh.writes, ['POST /repos/taco3064/gh-nibfin/issues/1/comments']);
  // With an nibfin-e2e covering Issue as well, that one receives the next run's comment.
  gh.addIssue(E2E, { title: 'Fix a here', labels: ['scope'], body: origin(E2E, 1) });
  const next = await file(gh, '43', legSubject());
  equal(next.url, 'https://github.com/taco3064/nibfin-e2e/issues/2');
});

test('a re-run attempt of the same run does not comment twice, also after a crash before read-back', async () => {
  const gh = scopeCovering();
  equal((await file(gh, '42', legSubject())).decision, 'commented');
  const again = await file(gh, '42', legSubject());
  equal(again.decision, 'already commented');
  equal(again.number, 2);
  match(again.reason, /this run commented linux on taco3064\/nibfin-e2e#2/);
  equal(gh.repo(E2E)[1]?.comments.length, 1);

  const crashed = scopeCovering();
  crashed.crash = { at: 'GET /repos/taco3064/nibfin-e2e/issues/2' };
  equal((await file(crashed, '42', legSubject())).decision, 'failed');
  const redo = await file(crashed, '42', legSubject());
  equal(redo.decision, 'already commented');
  equal(crashed.repo(E2E)[1]?.comments.length, 1);
  equal(crashed.repo(E2E).length, 2);

  // A new leg of the same run is commented on its own.
  const more = await file(gh, '42', legSubject(undefined, ['linux', 'macos']));
  equal(more.decision, 'commented');
  match(gh.repo(E2E)[1]?.comments[1]?.body ?? '', /leg macos -->$/);
  equal(gh.repo(E2E)[1]?.comments[1]?.body.includes('leg linux'), false);
});

test('files a new request when the failure recurs after the covering Issue is closed', async () => {
  const gh = scopeCovering();
  equal((await file(gh, '42', legSubject())).decision, 'commented');
  (gh.repo(E2E)[1] as { state: string }).state = 'closed';
  const f = await file(gh, '43', legSubject());
  equal(f.decision, 'created');
  equal(f.number, 3);
  equal(gh.repo(E2E)[1]?.comments.length, 1);
});

test('a covering Issue closed while this run comments leads to a new request', async () => {
  const gh = scopeCovering();
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path.endsWith('/issues/2/comments')) (gh.repo(E2E)[1] as { state: string }).state = 'closed';
  };
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'created');
  equal(f.number, 3);
  match(f.reason, /covering taco3064\/nibfin-e2e#2 was closed while this run commented/);
});

test('unrelated Origin chains, prose mentions and private or foreign repositories do not count', async () => {
  const cases: [string, (gh: FakeGate) => void][] = [
    ['another title', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: b', state: 'closed', labels: ['request'] });
      gh.addIssue(E2E, { title: 'Fix b', labels: ['scope'], body: origin(E2E, 1) });
    }],
    ['a prose mention', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue(E2E, { title: 'Fix', labels: ['scope'], body: `See https://github.com/${E2E}/issues/1\n${origin(E2E, 9)}` });
    }],
    ['a private repository', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue('taco3064/hidden', { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
      gh.privateRepos.add('taco3064/hidden');
    }],
    ['another owner', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue('someone/else', { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
    }],
    ['an unlabelled Issue', (gh) => {
      gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
      gh.addIssue(E2E, { title: 'Fix', labels: [], body: origin(E2E, 1) });
    }],
  ];
  for (const [name, setup] of cases) {
    const gh = new FakeGate();
    setup(gh);
    const f = await file(gh, '42', legSubject());
    equal(f.decision, 'created', name);
    equal(gh.writes.filter((w) => w.endsWith('/comments')).length, 0, name);
  }
});

test('an unreadable chain Issue is named with its call and cause while the subject is still filed', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(E2E, { title: 'Fix a', labels: ['scope'], body: origin(E2E, 1) });
  gh.deny.set('GET /repos/taco3064/nibfin-e2e/issues/1/timeline', 403);
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'created');
  equal(f.number, 3);
  match(f.reason, /could not be read \(taco3064\/nibfin-e2e#1: GitHub GET \/repos\/taco3064\/nibfin-e2e\/issues\/1\/timeline returned 403/);

  // The earlier requests' list is the same call as the open requests' one, so it is denied only
  // after the filing context was read.
  const list = new FakeGate();
  list.afterRead = (path) => {
    if (path.includes('state=all&since')) list.deny.set('GET /repos/taco3064/nibfin-e2e/issues', 500);
  };
  const g = await file(list, '42', legSubject());
  equal(g.decision, 'created');
  match(g.reason, /could not be read \(earlier requests: GitHub GET \/repos\/taco3064\/nibfin-e2e\/issues returned 500/);
});

test('a failed comment write on the covering Issue is named and the subject is filed', async () => {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
  gh.addIssue(GH_NIBFIN, { title: 'Fix a there', labels: ['scope'], body: origin(E2E, 1) });
  gh.deny.set('POST /repos/taco3064/gh-nibfin/issues/1/comments', 403);
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'created');
  equal(f.number, 2);
  match(f.reason, /commenting on covering taco3064\/gh-nibfin#1 \(scope\) failed \(GitHub POST .* returned 403/);
});

test('an open same-title request is still commented on, and other subjects read no timelines', async () => {
  const gh = scopeCovering();
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  const f = await file(gh, '42', legSubject());
  equal(f.decision, 'commented');
  equal(f.number, 3);
  deepEqual(timelineReads(gh), []);

  const other = new FakeGate();
  other.addIssue(E2E, { title: 'Job failed: a', state: 'closed', labels: ['request'] });
  other.addIssue(E2E, { title: 'Fix', labels: ['scope'], body: origin(E2E, 1) });
  const g = await file(other, '42', legSubject('Job failed: a'));
  equal(g.decision, 'created');
  deepEqual(timelineReads(other), []);
  deepEqual(other.reads.filter((r) => r.includes('state=all&labels')), []);
});

const target = (gh: FakeGate, runId = '42') => ({ gh, repository: E2E, assignee: 'taco3064', run: { marker: runMarker(runId), since: SINCE } });

/** A repository with an open request, a closed one this run filed a leg on, and a pull request. */
function seeded(): FakeGate {
  const gh = new FakeGate();
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'], body: 'older' });
  gh.addIssue(E2E, { title: 'Scenario failed: b', labels: ['request'], assignees: ['taco3064'], body: `${runMarker('42')}\n${legMarker('42', 'linux')}`, state: 'closed' });
  gh.addIssue(E2E, { title: 'Scenario failed: b', labels: ['request'], pull_request: true });
  gh.addIssue(E2E, { title: 'unrelated', labels: ['request'] });
  gh.repo(E2E)[0]?.comments.push({ body: `${runMarker('42')}\n${legMarker('42', 'windows')}`, updated_at: gh.now() });
  return gh;
}

test('the shared reads give the context that listing gives, also after a round trip through JSON', async () => {
  const subjects = [legSubject('Scenario failed: a', ['linux', 'windows'])('42'), legSubject('Scenario failed: b')('42'), { title: 'plain', body: 'x' }];
  const carry = { records: [] };
  const listed = await filingContext(target(seeded()), subjects, carry);
  const gh = seeded();
  const shared = JSON.parse(JSON.stringify(await readShared(target(gh), [...subjects.map((s) => s.title), 'Scenario failed: c']))) as SharedReads;
  equal(shared.titles.length, 4);
  deepEqual(shared.open.map((i) => i.number), [1]);
  deepEqual(shared.issues.map((i) => i.issue.number), [2, 1]);
  const snapshot = await filingContext(target(gh), subjects, carry, shared);
  // Listing reads every open request; the snapshot keeps those of the run's titles, which are all the subjects use.
  const used = (ctx: Awaited<ReturnType<typeof filingContext>>) => ({
    ...saveContext(ctx),
    keep: undefined,
    open: saveContext(ctx).open.filter(([title]) => subjects.some((s) => s.title === title)),
  });
  deepEqual(used(snapshot), used(listed));
  deepEqual(saveContext(snapshot).keep, shared.titles);
  equal(listed.keep, undefined);
  // The run's marks are found: the comment on the open request, and the body of the closed one.
  deepEqual([...(snapshot.runIssues.get('Scenario failed: a')?.[0]?.legs ?? [])], ['windows']);
  deepEqual([...(snapshot.runIssues.get('Scenario failed: b')?.[0]?.legs ?? [])], ['linux']);
});

test('a saved context loads to the same context, with its earlier requests and the carry', async () => {
  const gh = seeded();
  const subjects = [legSubject('Scenario failed: a')('42')];
  const carry = { records: [{ marker: runMarker('42'), title: 'Scenario failed: a', number: 1, created: false, legs: ['linux'] }] };
  const made = await filingContext(target(gh), subjects, carry, { ...(await readShared(target(gh), ['Scenario failed: a'])), earlier: [['Scenario failed: a', []]] });
  const saved = JSON.parse(JSON.stringify(saveContext(made))) as SavedContext;
  deepEqual(saved.requests, { ok: true, map: [['Scenario failed: a', []]] });
  ok(saved.carried);
  const loaded = loadContext(saved, target(gh), carry);
  deepEqual(saveContext(loaded), saved);
  equal(loaded.carry, carry);
  deepEqual([...(await (loaded.requests as Promise<Map<string, unknown[]>>)).keys()], ['Scenario failed: a']);
  // A context with nothing optional saves nothing optional.
  const bare = loadContext({ open: [], runIssues: [], known: [] }, target(gh));
  deepEqual(saveContext(bare), { open: [], runIssues: [], known: [] });
});

test('an earlier-requests read that failed stays failed for the filing that loads it, and is named', async () => {
  const gh = new FakeGate();
  const ctx = loadContext({ open: [], runIssues: [], known: [], requests: { failed: 'GitHub GET /x returned 502' } }, target(gh));
  const filed = await fileSubject(ctx, legSubject('Scenario failed: a')('42'));
  equal(filed.decision, 'created');
  match(filed.reason, /the Origin chain could not be read \(earlier requests: GitHub GET \/x returned 502\)/);
  deepEqual(saveContext(ctx).requests, { failed: 'GitHub GET /x returned 502' });
  // A load that is never asked for the read leaves no unhandled rejection behind.
  loadContext({ open: [], runIssues: [], known: [], requests: { failed: 'unused' } }, target(gh));
});

test('the earlier requests are kept only for the titles of the run, and a failed read is recorded', async () => {
  const gh = seeded();
  const subjects = [legSubject('Scenario failed: c')('42')];
  const ctx = await filingContext(target(gh), subjects, undefined, await readShared(target(gh), ['Scenario failed: c', 'Scenario failed: a']));
  await fileSubject(ctx, subjects[0] as Subject);
  const map = (ctx.settled as { map: Map<string, unknown[]> }).map;
  deepEqual([...map.keys()], ['Scenario failed: a']);

  const broken = new FakeGate();
  broken.deny.set(`GET /repos/${E2E}/issues`, 502);
  const failing = await filingContext(target(seeded()), subjects);
  failing.gh = broken;
  const filed = await fileSubject(failing, subjects[0] as Subject);
  match(filed.reason, /earlier requests|returned 502/);
  match(JSON.stringify(failing.settled), /returned 502/);
});
