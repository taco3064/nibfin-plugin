/* The filing job with a saved setting and the public list format. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FilingJob, type JobInput } from '../../src/filing/job.ts';
import { FakeGate } from './fake.ts';
import { origin } from './helpers.ts';
import {
  doc,
  drain,
  fresh,
  handoff,
  hub,
  input,
  job,
  jobOf,
  legScenario,
  logs,
  plain,
  reasons,
  REPO,
  RUN,
  setJob,
  storage,
  stored,
  UBUNTU,
  upload,
} from './job-helpers.ts';

const OTHER = 'taco3064/other';
const TOKENS = 'POST /app/installations/9/access_tokens';
const PERMISSION = `GET /repos/${REPO}/collaborators/alice/permission`;
const RUNS = `GET /repos/${REPO}/actions/workflows/ci.yml/runs`;

const admin = () => Response.json({ permission: 'admin', user: { id: 5, login: 'alice' } });

const saved: Partial<JobInput> = {
  setter: { id: 5, login: 'alice' },
  assignee: 'alice',
  installationId: 9,
  repositoryId: 90,
  workflow: '.github/workflows/ci.yml',
  format: 2,
};

/** A GitHub with Issues in several repositories, where alice is admin of the workflow's own. */
function setUp(): FakeGate {
  const gate = new FakeGate();
  hub.gate = gate;
  hub.override.set(TOKENS, () => Response.json({ token: 'wide' }, { status: 201 }));
  hub.override.set(PERMISSION, admin);
  return gate;
}

const list = (requests: unknown[]) => ({ version: 2, requests });
const run = async (over: Partial<JobInput> = {}) => {
  await handoff({ ...saved, ...over });
  await drain(80);
  assert.equal(stored('job')?.status, 'finished');
};
const decisions = () => logs().filter((l) => l.reason === 'filing-decision').map((l) => l.decision);
const issuesOf = (gate: FakeGate, repo = REPO) => gate.repo(repo);

/** The same run delivered again to a job whose state is gone. */
async function again(over: Partial<JobInput> = {}): Promise<void> {
  storage.data.clear();
  storage.alarm = null;
  await run(over);
}

test('each entry is one request, assigned to its assignee else the setter, and a redelivery files nothing twice', async () => {
  const gate = setUp();
  hub.override.set(`GET /repos/${REPO}/assignees/ann`, () => new Response(null, { status: 204 }));
  hub.jobs = { jobs: [jobOf({ name: 'build' })] };
  upload('requests', list([{ ...plain('one'), assignee: 'ann' }, plain('two'), { ...plain('three'), assignee: 'gone' }]));
  await run();
  assert.deepEqual(issuesOf(gate).map((i) => [i.title, i.assignees, i.labels]), [
    ['one', ['ann'], ['request']],
    ['two', ['alice'], ['request']],
    ['three', ['alice'], ['request']],
  ]);
  assert.ok(issuesOf(gate)[0]?.body.startsWith(`<!-- nibfin-plus:run ${RUN} -->\n`));
  assert.match(String(logs().find((l) => l.title === 'three' && l.reason === 'filing-decision')?.notAssignable), /gone/);
  assert.ok(hub.calls.includes(TOKENS));
  assert.equal(hub.calls.filter((c) => c === PERMISSION).length, 1);

  gate.writes = [];
  await again();
  assert.deepEqual(gate.writes, []);
});

test('an open request with the same title is commented once with the run', async () => {
  const gate = setUp();
  gate.addIssue(REPO, { title: 'one', labels: ['request'] });
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', list([plain('one')]));
  await run();
  await again();
  assert.equal(issuesOf(gate).length, 1);
  assert.equal(issuesOf(gate)[0]?.comments.length, 1);
});

test('platforms become sections of one Issue, and a redo adds only the sections not yet written', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf()] };
  const title = 'Scenario failed: a';
  upload('requests-linux', list([{ ...plain(title, 'on linux'), platform: 'linux' }]));
  await run();
  assert.match(issuesOf(gate)[0]?.body ?? '', /### linux\n\non linux/);
  // The public format has no covering lookup of its own.
  assert.ok(!hub.calls.some((c) => c.includes('timeline')));

  upload('requests-macos', list([{ ...plain(title, 'on macos'), platform: 'macos' }]));
  await again();
  assert.equal(issuesOf(gate).length, 1);
  assert.deepEqual(issuesOf(gate)[0]?.comments.map((c) => c.body.includes('on macos') && !c.body.includes('on linux')), [true]);
});

test('lists are merged in artifact name order, so `requests` decides a title before `requests-<x>`', async () => {
  const gate = setUp();
  gate.addIssue(REPO, { title: 'tracking', labels: [] });
  hub.override.set(`GET /repos/${REPO}/assignees/ann`, () => new Response(null, { status: 204 }));
  hub.jobs = { jobs: [jobOf()] };
  upload('requests-linux', list([{ ...plain('one', 'on linux'), platform: 'linux' }]));
  upload('requests', list([{ ...plain('one', 'whole run'), assignee: 'ann', commentOn: `${REPO}#1` }]));
  await run();
  assert.equal(issuesOf(gate).length, 1);
  assert.deepEqual(issuesOf(gate)[0]?.comments.map((c) => c.body.includes('whole run')), [true]);
  assert.deepEqual(logs().filter((l) => l.reason === 'filing-entry-dropped').map((l) => l.artifact), ['requests-linux']);
});

test('entries naming an Issue are comments there, each once, and leave a request of that Issue\'s title to its own entry', async () => {
  const gate = setUp();
  gate.addIssue(REPO, { title: 'target', labels: ['request'] });
  // A comment may come without a body.
  gate.repo(REPO)[0]?.comments.push({ updated_at: gate.now() } as { body: string; updated_at: string });
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', list([
    { ...plain('a', 'about a'), commentOn: `${REPO}#1` },
    { ...plain('b', 'linux of b'), commentOn: `${REPO}#1`, platform: 'linux' },
    { ...plain('b', 'mac of b'), platform: 'macos' },
    { ...plain('c', 'linux of c'), commentOn: `${REPO}#1`, platform: 'linux' },
    plain('target', 'its own entry'),
  ]));
  await run();
  assert.equal(issuesOf(gate).length, 1);
  assert.equal(issuesOf(gate)[0]?.comments.length, 5);
  assert.deepEqual(decisions(), ['commented', 'commented', 'commented', 'commented']);

  gate.writes = [];
  await again();
  assert.deepEqual(gate.writes, []);
  assert.deepEqual(decisions().slice(4), ['already commented', 'already commented', 'already commented', 'already commented']);
});

test('a comment goes to another repository only where the setter is admin; else a request is filed with the reason', async () => {
  const gate = setUp();
  for (const repo of [OTHER, 'taco3064/theirs', 'taco3064/hidden', 'someone/else']) gate.addIssue(repo, { title: 'x' });
  gate.deny.set(`GET /repos/${REPO}/issues/99/comments`, 404);
  hub.override.set(`GET /repos/${OTHER}`, () => Response.json({}));
  hub.override.set(`GET /repos/${OTHER}/collaborators/alice/permission`, admin);
  hub.override.set('GET /repos/taco3064/theirs', () => Response.json({}));
  hub.override.set('GET /repos/taco3064/theirs/collaborators/alice/permission', () => Response.json({ permission: 'write', user: { id: 5 } }));
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', list([
    { ...plain('allowed'), commentOn: `${OTHER}#1` },
    { ...plain('same repository again'), commentOn: `${OTHER}#1` },
    { ...plain('not admin'), commentOn: 'taco3064/theirs#1' },
    { ...plain('not installed'), commentOn: 'taco3064/hidden#1' },
    { ...plain('another account'), commentOn: 'someone/else#1' },
    { ...plain('missing target'), commentOn: `${REPO}#99` },
  ]));
  await run();
  assert.equal(issuesOf(gate, OTHER)[0]?.comments.length, 2);
  for (const repo of ['taco3064/theirs', 'taco3064/hidden', 'someone/else']) assert.equal(issuesOf(gate, repo)[0]?.comments.length, 0);
  assert.deepEqual(issuesOf(gate).map((i) => i.title), ['not admin', 'not installed', 'another account', 'missing target']);
  assert.ok(!hub.calls.includes('GET /repos/someone/else'));
});

test('for a job handed over without a setter a version 2 comment goes wherever the token reaches', async () => {
  const gate = new FakeGate();
  hub.gate = gate;
  gate.addIssue('someone/else', { title: 'x' });
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', list([{ ...plain('a'), commentOn: 'someone/else#1' }]));
  await handoff({ format: 1, workflow: '.github/workflows/e2e.yml' });
  await drain();
  assert.equal(issuesOf(gate, 'someone/else')[0]?.comments.length, 1);
});

test('a setter who is no longer admin files nothing', async () => {
  const gate = setUp();
  hub.override.set(PERMISSION, () => Response.json({ permission: 'admin', user: { id: 6 } }));
  hub.jobs = { jobs: [jobOf({ conclusion: 'failure' })] };
  await run();
  assert.deepEqual(gate.writes, []);
  assert.ok(reasons().includes('filing-setting-inactive'));
  assert.ok(!hub.calls.some((c) => c.endsWith('/artifacts')));
});

test('a permission that cannot be read fails the step, which runs again', async () => {
  setUp();
  hub.override.set(PERMISSION, () => new Response('{}', { status: 403 }));
  await handoff(saved);
  await assert.rejects(job.alarm());
  assert.deepEqual(stored('job')?.cursor, { step: 'read-run' });
});

test('a failed run with version 2 and no list files one request for the workflow; a successful one files nothing', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf({ name: 'build', conclusion: 'failure' }), jobOf({ name: 'lint', conclusion: 'neutral' })] };
  await run();
  assert.deepEqual(issuesOf(gate).map((i) => [i.title, i.assignees]), [['Job failed: ci.yml', ['alice']]]);

  fresh();
  const quiet = setUp();
  hub.jobs = { jobs: [jobOf({ name: 'build' })] };
  await run();
  assert.deepEqual(quiet.writes, []);
});

test('a version 2 run with an unusable list files one request that says why', async () => {
  for (const [content, over, problem] of [
    ['not json', {}, 'the file is not valid JSON'],
    [{ version: 3 }, {}, 'version is not 1 or 2'],
    [list([{}]), {}, 'requests[0].title'],
    [list([]), { expired: true }, 'expired'],
  ] as [unknown, Record<string, unknown>, string][]) {
    fresh();
    const gate = setUp();
    hub.jobs = { jobs: [jobOf()] };
    upload('requests', content, over);
    await run();
    assert.deepEqual(issuesOf(gate).map((i) => i.title), ['Job failed: ci.yml']);
    assert.ok(issuesOf(gate)[0]?.body.includes(problem), problem);
  }
});

test('a cancelled version 2 run files nothing when a newer run of the workflow started', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf({ conclusion: 'cancelled' })] };
  hub.override.set(RUNS, () => Response.json({ workflow_runs: [{ id: 900, created_at: '2026-11-27T09:10:00Z' }] }));
  await run();
  assert.deepEqual(gate.writes, []);
  assert.ok(reasons().includes('filing-not-filed'));
});

test('a setting declaring version 1 keeps the version 1 rules for a run without a usable file', async () => {
  const gate = setUp();
  gate.addIssue(REPO, { title: 'Job failed: run (ubuntu-24.04)', labels: ['request'] });
  hub.jobs = { jobs: [jobOf({ conclusion: 'failure' }), jobOf({ name: 'run (ubuntu-24.04)', conclusion: 'failure' })] };
  upload(UBUNTU, 'not json');
  await run({ format: 1 });
  assert.deepEqual(issuesOf(gate).map((i) => i.title), ['Job failed: run (ubuntu-24.04)', 'Job failed: report']);
  assert.equal(issuesOf(gate)[0]?.comments.length, 1);
  assert.match(issuesOf(gate)[1]?.body ?? '', /artifact requests: missing/);
});

test('a usable file is filed by its own version, whatever the setting declares', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf({ conclusion: 'failure' })] };
  upload('requests', list([plain('public')]));
  await run({ format: 1 });
  assert.deepEqual(issuesOf(gate).map((i) => i.title), ['public']);

  fresh();
  const old = setUp();
  hub.jobs = { jobs: [jobOf(), jobOf({ name: 'run (ubuntu-24.04)', conclusion: 'failure' })] };
  upload('requests', doc([plain('old')]));
  upload(UBUNTU, 'not json');
  await run();
  assert.deepEqual(issuesOf(old).map((i) => i.title), ['old', 'Job failed: run (ubuntu-24.04)']);
});

test('a run with files of both versions files each by its own, each with its own marker, without a duplicate title', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf(), jobOf({ name: 'run (ubuntu-24.04)' })] };
  upload('requests', doc([plain('shared'), plain('old')]));
  upload('requests-new', list([plain('shared', 'new text'), plain('new')]));
  await run();
  assert.deepEqual(issuesOf(gate).map((i) => i.title), ['shared', 'old', 'new']);
  assert.match(issuesOf(gate)[0]?.comments[0]?.body ?? '', /^<!-- nibfin-plus:run/);

  gate.writes = [];
  await again();
  assert.deepEqual(gate.writes, []);
});

test('a merged batch that follows a version 1 batch with only invalid input still reads its own', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf(), jobOf({ name: 'run (ubuntu-24.04)', conclusion: 'failure' })] };
  upload('requests', doc([plain('old')]));
  upload('requests-new', list([plain('new')]));
  upload(UBUNTU, 'not json');
  await run();
  assert.deepEqual(issuesOf(gate).map((i) => i.title), ['old', 'Job failed: run (ubuntu-24.04)', 'new']);
});

test('log mode names what a version 2 run would file and writes nothing', async () => {
  const gate = setUp();
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', list([{ ...plain('a'), platform: 'linux' }]));
  await run({ mode: 'log' });
  assert.deepEqual(gate.writes, []);
  assert.deepEqual(logs().filter((l) => l.reason === 'filing-would-file').map((l) => [l.title, l.platforms]), [['a', ['linux']]]);
});

test('the setting of a job without a stored input lacking a format counts as version 1', async () => {
  hub.jobs = { jobs: [jobOf({ conclusion: 'failure' })] };
  await handoff({ ...input(), format: undefined });
  await drain();
  assert.deepEqual(hub.issues.map((i) => i.title), ['Job failed: report']);
});

for (const [name, answer] of [
  ['refuses', () => new Response('{}', { status: 422 })],
  ['answers without a token', () => Response.json({}, { status: 201 })],
] as const) {
  test(`when the installation ${name}, the step of a saved setting fails`, async () => {
    setUp();
    hub.override.set(TOKENS, answer);
    await handoff(saved);
    await assert.rejects(job.alarm());
  });
}

test('a version 1 covering comment of a saved setting goes only where the setter is admin', async () => {
  for (const allowed of [false, true]) {
    fresh();
    const gate = setUp();
    const root = gate.addIssue(REPO, { title: 'Scenario failed: a', state: 'closed', labels: ['request'] });
    gate.addIssue(OTHER, { title: 'covering', labels: ['scope'], body: origin(REPO, root.number) });
    hub.override.set(`GET /repos/${OTHER}`, () => Response.json({}));
    hub.override.set(`GET /repos/${OTHER}/collaborators/alice/permission`, allowed ? admin : () => Response.json({}, { status: 403 }));
    hub.jobs = { jobs: [jobOf(), jobOf({ name: 'run (ubuntu-24.04)' })] };
    upload('requests', doc([legScenario(['linux'])]));
    await run({ format: 1 });
    assert.equal(issuesOf(gate, OTHER)[0]?.comments.length, allowed ? 1 : 0);
    assert.equal(issuesOf(gate).length, allowed ? 1 : 2);
  }
});

test('a saved setting with an unusable App key fails the step without a call', async () => {
  const broken = new FilingJob({ storage }, { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'not a key' });
  setJob(broken);
  await handoff(saved);
  await assert.rejects(broken.alarm());
  assert.deepEqual(hub.calls, []);
  assert.equal(logs().at(-1)?.status, null);
});

test('a read stored before reads carried a version counts as version 1', async () => {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', doc([plain('old')]));
  await handoff();
  // read-run, then read-artifact
  for (let i = 0; i < 2; i += 1) {
    storage.alarm = null;
    await job.alarm();
  }
  const read = { ...stored('read:0') };
  delete read.version;
  storage.data.set('read:0', read);
  storage.alarm = Date.now();
  await drain();
  assert.deepEqual(hub.issues.map((i) => i.title), ['old']);
});

test('a version 1 file that does not validate is unusable and its job is filed', async () => {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', { version: 1 });
  await handoff();
  await drain();
  assert.deepEqual(hub.issues.map((i) => i.title), ['Job failed: report']);
  assert.match(hub.issues[0]?.body ?? '', /run\.id is not this run/);
});

test('a job handed over before the workflow path was passed names the e2e workflow', async () => {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests-a', list([]));
  upload('requests-b', 'not json');
  await handoff({ ...input(), workflow: undefined });
  await drain();
  assert.deepEqual(hub.issues.map((i) => i.title), ['Job failed: e2e.yml']);
});

test('a comment on a named Issue files a request only when GitHub refused it, not when its outcome is unknown', async () => {
  const comment = `POST /repos/${REPO}/issues/1/comments`;
  for (const [status, requests, decision] of [[502, ['x'], 'failed'], [403, ['x', 'a'], 'created']] as const) {
    fresh();
    const gate = setUp();
    gate.addIssue(REPO, { title: 'x' });
    hub.override.set(comment, () => Response.json({}, { status }));
    hub.jobs = { jobs: [jobOf()] };
    upload('requests', list([{ ...plain('a'), commentOn: `${REPO}#1` }]));
    await run();
    assert.deepEqual(issuesOf(gate).map((i) => i.title), requests);
    assert.deepEqual(decisions().slice(-1), [decision]);
  }
});
