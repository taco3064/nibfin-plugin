import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import {
  failedJobs,
  laterRetest,
  parseRequestsFile,
  type Artifact,
  type E2eLine,
  type E2eRun,
  type FilingMode,
  type Job,
} from '../../src/filing/e2e-run.ts';
import { filingClient } from '../../src/filing/client.ts';
import { FakeGate } from './fake.ts';
import { fileE2eRun } from './one-pass.ts';
import { E2E, legMarker, legSubject, origin, runMarker } from './helpers.ts';
import { zipOf } from './zip-build.ts';

const RUN = 500;
const SINCE = '2026-11-27T09:00:00Z';
const BEFORE = '2026-11-26T09:00:00Z';
const DURING = '2026-11-27T09:05:00Z';
const UPLOADED = '2026-11-27T09:20:00Z';
const WINDOWS = 'requests-windows-2025';
const UBUNTU = 'requests-ubuntu-24.04';
const RETEST = 'e2e · retest taco3064/nibfin-core#7';
const RUNS = `/repos/${E2E}/actions/workflows/e2e.yml/runs`;

type WorkflowRun = { id?: unknown; display_title?: string; created_at?: string };

/** The filing fake, extended with the run and the later-run reads of GitHub Actions. */
class FakeActions extends FakeGate {
  runs: WorkflowRun[] = [];
  title: string | undefined = RETEST;
  calls: string[] = [];

  override async rest<T>(method: string, path: string, body?: unknown) {
    this.calls.push(path);
    if (path === `/repos/${E2E}/actions/runs/${RUN}`) {
      if (this.deny.has('run')) throw new Error(`GitHub GET ${path} returned 502`);
      return { status: 200, data: { display_title: this.title } as T };
    }
    if (path.startsWith(RUNS)) {
      if (this.deny.has('runs')) throw new Error(`GitHub GET ${RUNS} returned 502`);
      return { status: 200, data: this.runs as T };
    }
    return super.rest<T>(method, path, body);
  }

  override async list<T>(path: string) {
    return (await this.rest<T[]>('GET', path)).data;
  }
}

let gh: FakeActions;
let lines: E2eLine[];
let downloads: number[];
let archives: Map<number, Uint8Array>;
let artifacts: Artifact[];
let jobs: Job[];
let nextId: number;
let onLine: ((line: E2eLine) => void) | undefined;

beforeEach(() => {
  gh = new FakeActions();
  lines = [];
  downloads = [];
  archives = new Map();
  artifacts = [];
  nextId = 1;
  onLine = undefined;
  jobs = [job('report'), job('run (windows-2025)'), job('run (ubuntu-24.04)')];
});

function job(name: string, over: Partial<Job> = {}): Job {
  return {
    name,
    conclusion: 'success',
    started_at: DURING,
    run_attempt: 1,
    runner_name: 'runner-1',
    html_url: `https://github.com/${E2E}/actions/runs/${RUN}/job/1`,
    steps: [],
    ...over,
  };
}

const setJob = (name: string, over: Partial<Job>) => {
  jobs = jobs.map((j) => (j.name === name ? { ...j, ...over } : j));
};

type Doc = Record<string, unknown>;

function doc(requests: unknown[], over: Doc = {}, leg: unknown = null): Doc {
  return {
    version: 1,
    run: { id: String(RUN), attempt: 1, url: 'https://example', marker: runMarker(String(RUN)) },
    leg,
    requests,
    ...over,
  };
}

const legDoc = (requests: unknown[]) => doc(requests, {}, { runner: 'runner-1' });
const plain = (title: string) => ({ title, body: `body of ${title}` });
const scenario = (platforms: string[]) => legSubject('Scenario failed: a', platforms)(String(RUN));

/** Adds an artifact whose zip holds `content` as requests.json. */
function upload(name: string, content: unknown, over: Partial<Artifact> = {}): Artifact {
  const id = nextId++;
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  archives.set(id, zipOf([{ name: 'requests.json', data: text, deflate: true }]));
  const artifact = { id, name, expired: false, created_at: UPLOADED, ...over };
  artifacts.push(artifact);
  return artifact;
}

async function run(mode: FilingMode = 'write', over: Partial<E2eRun> = {}): Promise<void> {
  await fileE2eRun({
    client: gh,
    repository: E2E,
    assignee: 'taco3064',
    run: { id: RUN, attempt: 1, since: SINCE, url: 'https://run.example', title: RETEST, ...over },
    artifacts,
    jobs,
    mode,
    log: (line) => {
      lines.push(line);
      onLine?.(line);
    },
    download: async (id) => {
      downloads.push(id);
      const data = archives.get(id);
      return data
        ? { ok: true, data, status: 200 }
        : { ok: false, reason: 'github-api-failed', step: 'artifact', status: 410 };
    },
  });
}

const issues = () => gh.repo(E2E);
const titles = () => issues().map((i) => i.title);
const decisions = () => lines.flatMap((l) => (l.reason === 'filing-decision' ? [`${l.title}: ${l.decision}`] : []));
const states = () =>
  Object.fromEntries(lines.flatMap((l) => (l.reason === 'filing-artifact' ? [[l.artifact, l.state]] : [])));
const problemOf = (name: string) =>
  lines.flatMap((l) => (l.reason === 'filing-artifact' && l.artifact === name ? [l.problem] : []))[0];
const laterReads = () => gh.calls.filter((path) => path.startsWith(RUNS));
const runReads = () => gh.calls.filter((path) => path === `/repos/${E2E}/actions/runs/${RUN}`);

const expected = { runId: RUN, runAttempt: 1, leg: false };

test('a valid file is read, ignoring fields the format does not name', () => {
  const legs = { ...scenario(['linux', 'macos']).legs, extra: 1 };
  const text = JSON.stringify(doc([{ title: 't', body: 'b', comment: 'c', legs, labels: ['pause'], extra: 1 }], { extra: true }));
  const parsed = parseRequestsFile(text, expected);
  assert.ok(parsed.ok);
  assert.equal(parsed.file.marker, runMarker(String(RUN)));
  assert.deepEqual(parsed.file.requests[0]?.legs?.platforms, ['linux', 'macos']);
  assert.equal(parsed.file.requests[0]?.comment, 'c');
  // The format names no labels, so a file cannot add one such as `pause` to a new request.
  assert.equal(parsed.file.requests[0]?.labels, undefined);
});

test('an unusable file is refused with a problem that names the field and quotes nothing', () => {
  const SECRET = 'quoted-input';
  const good = scenario(['linux', 'macos']).legs as NonNullable<ReturnType<typeof scenario>['legs']>;
  const withLegs = (legs: unknown) => doc([{ title: 't', body: 'b', legs }]);
  const runWith = (over: Doc) => doc([], { run: { id: String(RUN), attempt: 1, marker: runMarker(String(RUN)), ...over } });
  const [first, second, both] = good.texts as [unknown, unknown, unknown];
  const cases: [unknown, RegExp, boolean?][] = [
    [`{"version": 1, ${SECRET}`, /not valid JSON/],
    ['[]', /version/],
    [doc([], { version: 2 }), /version/],
    [doc([], { run: null }), /run\.id/],
    [runWith({ id: '501' }), /run\.id/],
    [runWith({ id: RUN }), /run\.id/],
    [runWith({ marker: runMarker('501') }), /run\.marker/],
    [runWith({ attempt: 2 }), /run\.attempt/],
    [runWith({ attempt: 0 }), /run\.attempt/],
    [runWith({ attempt: 1.5 }), /run\.attempt/],
    [runWith({ attempt: '1' }), /run\.attempt/],
    [doc([], {}, { runner: 'r' }), /leg is not null/],
    [doc([]), /leg does not name a runner/, true],
    [doc([], {}, { runner: 1 }), /leg does not name a runner/, true],
    [doc([], { requests: {} }), /requests is not a list/],
    [doc([SECRET]), /requests\[0\] is not an object/],
    [doc([{ body: 'b' }]), /title/],
    [doc([{ title: '', body: 'b' }]), /title/],
    [doc([{ title: `${SECRET}\nsecond`, body: 'b' }]), /title/],
    [doc([plain('ok'), { title: 't' }]), /requests\[1\]\.body/],
    [doc([{ title: 't', body: 'b', comment: 1 }]), /comment/],
    [withLegs(SECRET), /legs is not an object/],
    [withLegs({ ...good, platforms: 'linux' }), /platforms/],
    [withLegs({ ...good, platforms: [] }), /platforms/],
    [withLegs({ ...good, platforms: ['linux', 'linux'] }), /platforms/],
    [withLegs({ ...good, platforms: ['linux', 2] }), /platforms/],
    [withLegs({ ...good, markers: null }), /markers/],
    [withLegs({ ...good, markers: { ...good.markers, macos: legMarker('501', 'macos') } }), /markers/],
    [withLegs({ ...good, texts: {} }), /texts/],
    [withLegs({ ...good, texts: [first, second] }), /texts/],
    [withLegs({ ...good, texts: [first, second, SECRET] }), /texts/],
    [withLegs({ ...good, texts: [first, second, { platforms: ['linux', 'macos'] }] }), /texts/],
    [withLegs({ ...good, texts: [first, second, { platforms: 'linux', text: 'x' }] }), /texts/],
    [withLegs({ ...good, texts: [first, second, { platforms: [], text: 'x' }] }), /texts/],
    [withLegs({ ...good, texts: [first, second, { platforms: ['macos', 'linux'], text: 'x' }] }), /texts/],
    [withLegs({ ...good, texts: [first, second, { platforms: ['linux', SECRET], text: 'x' }] }), /texts/],
    [withLegs({ ...good, texts: [first, both, both] }), /texts/],
  ];
  for (const [content, problem, leg] of cases) {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    const parsed = parseRequestsFile(text, { ...expected, leg: leg ?? false });
    assert.ok(!parsed.ok, text);
    assert.match(parsed.problem, problem, text);
    assert.ok(!parsed.problem.includes(SECRET), parsed.problem);
  }
});

test('leg files are filed in name order, then the final file, which converges on them', async () => {
  upload('requests', doc([scenario(['linux', 'windows']), plain('Coverage gap: R1.1')]));
  upload(WINDOWS, legDoc([scenario(['windows'])]));
  upload(UBUNTU, legDoc([scenario(['linux'])]));
  upload('result-ubuntu', 'not a requests artifact');
  upload('requestsx', 'not a requests artifact');
  await run();
  assert.deepEqual(decisions(), [
    'Scenario failed: a: created',
    'Scenario failed: a: commented',
    'Scenario failed: a: already filed',
    'Coverage gap: R1.1: created',
  ]);
  assert.deepEqual(Object.keys(states()), [UBUNTU, WINDOWS, 'requests']);
  assert.deepEqual(titles(), ['Scenario failed: a', 'Coverage gap: R1.1']);
  assert.deepEqual(issues()[0]?.assignees, ['taco3064']);
  assert.ok(issues()[0]?.body.startsWith(runMarker(String(RUN))));
  assert.equal(laterReads().length, 0);

  // A redo recognizes every write.
  const writes = gh.writes.length;
  lines = [];
  await run();
  assert.equal(gh.writes.length, writes);
  assert.ok(decisions().every((d) => d.endsWith('already filed') || d.endsWith('already commented')));
});

/** Runs `then` once, when the first batch has filed its first subject. */
function afterFirstBatch(then: () => void): void {
  onLine = (line) => {
    if (line.reason !== 'filing-decision') return;
    onLine = undefined;
    then();
  };
}

/** From here on, no issue or comment list shows the Issue or its comments. */
function lag(number: number): void {
  gh.unlisted.add(`${E2E}#${number}`);
  gh.unlistedComments.add(`${E2E}#${number}`);
}

const marked = (platform: string) => legMarker(String(RUN), platform);
const commentsOf = (number: number) => issues()[number - 1]?.comments.map((c) => c.body) ?? [];

test('a request a leg batch created counts in the final batch before any list shows it', async () => {
  upload(UBUNTU, legDoc([scenario(['linux'])]));
  upload('requests', doc([scenario(['linux', 'windows'])]));
  afterFirstBatch(() => lag(1));
  await run();
  assert.deepEqual(decisions(), ['Scenario failed: a: created', 'Scenario failed: a: commented']);
  assert.equal(issues().length, 1);
  assert.equal(commentsOf(1).length, 1);
  assert.ok(commentsOf(1)[0]?.includes(marked('windows')));
  assert.ok(!commentsOf(1)[0]?.includes(marked('linux')));
});

test('legs and plain subjects every batch shares are written once while lists lag', async () => {
  upload(UBUNTU, legDoc([scenario(['linux']), plain('Coverage gap: R1.1')]));
  upload(WINDOWS, legDoc([scenario(['windows'])]));
  upload('requests', doc([scenario(['linux', 'windows']), plain('Coverage gap: R1.1')]));
  gh.afterWrite = (method, path) => {
    if (method === 'POST' && path === `/repos/${E2E}/issues`) lag(issues().length);
  };
  await run();
  assert.deepEqual(decisions(), [
    'Scenario failed: a: created',
    'Coverage gap: R1.1: created',
    'Scenario failed: a: commented',
    'Scenario failed: a: already filed',
    'Coverage gap: R1.1: already filed',
  ]);
  assert.deepEqual(titles(), ['Scenario failed: a', 'Coverage gap: R1.1']);
  assert.equal(commentsOf(1).length, 1);
  assert.deepEqual(commentsOf(2), []);
});

test('a leg batch\'s comment on an open request is not repeated while its comment list lags', async () => {
  for (const title of ['Scenario failed: a', 'Coverage gap: R1.1']) {
    gh.addIssue(E2E, { title, labels: ['request'], assignees: ['taco3064'] });
  }
  upload(UBUNTU, legDoc([scenario(['linux']), plain('Coverage gap: R1.1')]));
  upload('requests', doc([scenario(['linux']), plain('Coverage gap: R1.1'), scenario(['linux', 'windows'])]));
  gh.unlistedComments.add(`${E2E}#1`).add(`${E2E}#2`);
  await run();
  assert.deepEqual(decisions(), [
    'Scenario failed: a: commented',
    'Coverage gap: R1.1: commented',
    'Scenario failed: a: already filed',
    'Coverage gap: R1.1: already commented',
    'Scenario failed: a: commented',
  ]);
  assert.equal(issues().length, 2);
  assert.equal(commentsOf(1).length, 2);
  assert.ok(!commentsOf(1)[1]?.includes(marked('linux')));
  assert.equal(commentsOf(2).length, 1);
});

test('a request closed between batches stays the filing, and only new legs get a new request', async () => {
  upload(UBUNTU, legDoc([scenario(['linux']), plain('Coverage gap: R1.1')]));
  upload('requests', doc([scenario(['linux']), plain('Coverage gap: R1.1'), scenario(['linux', 'windows'])]));
  onLine = (line) => {
    if (line.reason !== 'filing-decision' || line.title !== 'Coverage gap: R1.1') return;
    onLine = undefined;
    for (const issue of issues()) issue.state = 'closed';
    lag(1);
    lag(2);
  };
  await run();
  assert.deepEqual(decisions(), [
    'Scenario failed: a: created',
    'Coverage gap: R1.1: created',
    'Scenario failed: a: already filed',
    'Coverage gap: R1.1: already filed',
    'Scenario failed: a: created',
  ]);
  assert.equal(issues().length, 3);
  assert.ok(issues()[2]?.body.includes(marked('windows')));
  assert.ok(!issues()[2]?.body.includes(marked('linux')));
});

test('a request closed after the final batch listed it as open is not commented again', async () => {
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], assignees: ['taco3064'] });
  upload(UBUNTU, legDoc([scenario(['linux'])]));
  upload('requests', doc([scenario(['linux', 'windows'])]));
  afterFirstBatch(() => {
    gh.afterRead = (path) => {
      if (path.includes('state=open')) (issues()[0] as { state: string }).state = 'closed';
    };
  });
  await run();
  assert.deepEqual(decisions(), ['Scenario failed: a: commented', 'Scenario failed: a: created']);
  assert.equal(commentsOf(1).length, 1);
  assert.ok(issues()[1]?.body.includes(marked('windows')));
  assert.ok(!issues()[1]?.body.includes(marked('linux')));
});

/** An earlier closed request #1 and the open \`scope\` Issue #2 that came from it. */
function covered(): void {
  gh.addIssue(E2E, { title: 'Scenario failed: a', labels: ['request'], state: 'closed', updated_at: BEFORE });
  gh.addIssue(E2E, { title: 'Scoped work', labels: ['scope'], body: origin(E2E, 1) });
}

test('a leg batch\'s comment on a covering Issue is not repeated while its comment list lags', async () => {
  covered();
  upload(UBUNTU, legDoc([scenario(['linux'])]));
  upload('requests', doc([scenario(['linux']), scenario(['linux', 'windows'])]));
  afterFirstBatch(() => gh.unlistedComments.add(`${E2E}#2`));
  // The read-back of the final batch's own comment is a live read, so the list has caught up by then.
  gh.afterWrite = () => gh.unlistedComments.clear();
  await run();
  assert.deepEqual(decisions(), [
    'Scenario failed: a: commented',
    'Scenario failed: a: already commented',
    'Scenario failed: a: commented',
  ]);
  assert.equal(issues().length, 2);
  assert.equal(commentsOf(2).length, 2);
  assert.ok(commentsOf(2)[1]?.includes(marked('windows')));
  assert.ok(!commentsOf(2)[1]?.includes(marked('linux')));
});

test('a request a leg batch created leads to its covering Issue before any list shows it', async () => {
  upload(UBUNTU, legDoc([scenario(['linux'])]));
  upload('requests', doc([scenario(['linux', 'windows'])]));
  afterFirstBatch(() => {
    (issues()[0] as { state: string }).state = 'closed';
    gh.addIssue(E2E, { title: 'Scoped work', labels: ['scope'], body: origin(E2E, 1) });
    lag(1);
  });
  await run();
  assert.deepEqual(decisions(), ['Scenario failed: a: created', 'Scenario failed: a: commented']);
  assert.equal(issues().length, 2);
  assert.ok(commentsOf(2)[0]?.includes(marked('windows')));
});

test('a failed re-read of an earlier batch\'s request fails the later batch without a write', async () => {
  upload(UBUNTU, legDoc([plain('shared')]));
  upload('requests', doc([plain('shared')]));
  afterFirstBatch(() => gh.deny.set(`GET /repos/${E2E}/issues/1`, 502));
  await run();
  assert.deepEqual(decisions(), ['shared: created', 'shared: failed']);
  assert.equal(gh.writes.length, 1);
});

test('a file without requests makes no filing call', async () => {
  upload('requests', doc([]));
  await run();
  assert.deepEqual(gh.calls, []);
  assert.deepEqual(states(), { requests: 'usable' });
});

test('the newest upload of a name is used, with ties going to the highest id', async () => {
  upload('requests', doc([plain('new')]), { created_at: '2026-11-27T09:30:00Z' });
  upload('requests', doc([plain('old')]), { created_at: '2026-11-27T09:10:00Z' });
  upload('requests', doc([plain('undated')]), { created_at: undefined });
  upload(UBUNTU, legDoc([plain('tied, lower id')]));
  upload(UBUNTU, legDoc([plain('tied, higher id')]));
  await run();
  assert.deepEqual(titles(), ['tied, higher id', 'new']);
  assert.equal(downloads.length, 2);
});

test('a final file uploaded before the report last started is stale: it is not filed, and the job is', async () => {
  jobs = [job('report', { run_attempt: 2 })];
  upload('requests', doc([plain('from the earlier attempt')]), { created_at: BEFORE });
  await run('write', { attempt: 2 });
  assert.deepEqual(states(), { requests: 'stale' });
  // Read once, to learn which version it is: a version 2 list is never stale.
  assert.deepEqual(downloads, [1]);
  assert.deepEqual(titles(), ['Job failed: report']);
  assert.match(issues()[0]?.body ?? '', /uploaded before the job's last start \(stale\)/);
});

test('uploads of jobs carried over from an earlier attempt are used', async () => {
  const carried = { run_attempt: 2, started_at: '2026-11-26T08:00:00Z' };
  jobs = [job('report', carried), job('run (ubuntu-24.04)', carried), job('run (windows-2025)', { run_attempt: 2 })];
  upload(UBUNTU, legDoc([plain('carried leg')]), { created_at: BEFORE });
  upload('requests', doc([plain('carried report')]), { created_at: BEFORE });
  upload(WINDOWS, legDoc([plain('earlier leg')]), { created_at: BEFORE });
  await run('write', { attempt: 2 });
  assert.deepEqual(states(), { [UBUNTU]: 'usable', [WINDOWS]: 'stale', requests: 'usable' });
  assert.deepEqual(titles(), ['carried leg', 'carried report']);
});

test('the artifact of a skipped or never started job is stale, and a skipped report owes no file', async () => {
  jobs = [job('report', { conclusion: 'skipped' }), job('run (ubuntu-24.04)', { started_at: null })];
  upload('requests', doc([plain('x')]));
  upload(UBUNTU, legDoc([plain('y')]));
  await run();
  assert.deepEqual(states(), { [UBUNTU]: 'stale', requests: 'stale' });
  assert.deepEqual(gh.calls, []);
});

test('a skipped or absent report with no artifact files nothing', async () => {
  for (const list of [[job('report', { conclusion: 'skipped' })], [job('select')]]) {
    jobs = list;
    await run();
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(gh.calls, []);
});

test('a missing final file while the report ran files one Job failed request in the gate\'s layout', async () => {
  setJob('report', {
    conclusion: 'failure',
    runner_name: 'a`b',
    steps: [
      { name: 'ok', conclusion: 'success' },
      { name: 'skip', conclusion: 'skipped' },
      { name: 'report', conclusion: 'failure' },
      { conclusion: null },
    ],
  });
  await run();
  assert.deepEqual(states(), { requests: 'missing' });
  assert.deepEqual(titles(), ['Job failed: report']);
  const body = issues()[0]?.body ?? '';
  assert.ok(body.startsWith(`${runMarker(String(RUN))}\n`));
  for (const part of [
    'https://run.example (attempt 1)',
    'artifact requests: missing',
    `- Job: https://github.com/${E2E}/actions/runs/${RUN}/job/1`,
    '- Runner: `a\'b`',
    '- Related rules: none recorded (no result)',
    'report: failure\nunnamed step: no conclusion\n```',
  ]) assert.ok(body.includes(part), part);
  assert.ok(!body.includes('Cancelled but filed'));
  assert.ok(!body.includes('ok: success'));
  assert.ok(body.endsWith('choosing the owning repository or deciding whether it is transient; the Scope stage judges it.'));
  assert.ok(!body.includes('Proposal R'));
  assert.deepEqual(issues()[0]?.labels, ['request']);
  assert.equal(laterReads().length, 0);
});

test('an open request for the job gets one comment from the run', async () => {
  gh.addIssue(E2E, { title: 'Job failed: report', labels: ['request'], assignees: ['taco3064'] });
  await run();
  await run();
  assert.equal(issues()[0]?.comments.length, 1);
  assert.deepEqual(decisions(), ['Job failed: report: commented', 'Job failed: report: already commented']);
});

test('each unusable artifact files its job and none of its entries', async () => {
  upload('requests', doc([plain('final')]));
  upload(WINDOWS, '{"version": 1, "requ');
  upload(UBUNTU, legDoc([plain('expired')]), { expired: true });
  upload('requests-no-download', legDoc([]));
  archives.delete(nextId - 1);
  upload('requests-bad-zip', legDoc([]));
  archives.set(nextId - 1, new Uint8Array(30));
  upload('requests-odd  name', legDoc([]));
  jobs.push(job('run (no-download)', { steps: undefined, runner_name: null, html_url: undefined }), job('run (bad-zip)'));
  await run();
  assert.deepEqual(titles(), [
    'final',
    'Job failed: run (bad-zip)',
    'Job failed: run (no-download)',
    'Job failed: requests-odd name',
    'Job failed: run (ubuntu-24.04)',
    'Job failed: run (windows-2025)',
  ]);
  assert.equal(problemOf(WINDOWS), 'the file is not valid JSON');
  assert.equal(problemOf(UBUNTU), 'expired');
  assert.equal(problemOf('requests-no-download'), 'download failed');
  assert.equal(problemOf('requests-bad-zip'), 'bad zip');
  assert.equal(problemOf('requests-odd  name'), 'no job of this run has this name');
  const bare = issues()[2]?.body ?? '';
  for (const part of ['- Job: no link', '- Runner: none assigned', 'none reported']) assert.ok(bare.includes(part), part);
});

test('an unnamed job step and a long artifact name stay within one title line', async () => {
  const name = `requests-${'x'.repeat(400)}`;
  upload(name, legDoc([]));
  jobs = [];
  await run('log');
  const would = lines.find((l) => l.reason === 'filing-would-file');
  assert.ok(would && would.reason === 'filing-would-file');
  assert.ok(!would.title.includes('\n'));
  assert.ok(would.title.length < 300);
});

const later: WorkflowRun = { id: 600, display_title: RETEST, created_at: '2026-11-27T09:10:00Z' };

test('a report cancelled by a later delivery\'s retest is not filed', async () => {
  setJob('report', { conclusion: 'cancelled' });
  gh.runs = [later];
  await run();
  assert.deepEqual(gh.writes, []);
  assert.deepEqual(gh.reads, []);
  assert.equal(laterReads().length, 1);
  assert.equal(runReads().length, 0);
  assert.deepEqual(lines.at(-1), {
    reason: 'filing-not-filed',
    note: 'not filed: interrupted by a delivery',
    artifact: 'requests',
    job: 'report',
    laterRun: 600,
  });
});

const filedAnyway: [string, () => void, Partial<E2eRun>, RegExp][] = [
  ['the run is not a retest', () => {}, { title: 'e2e · manual' }, /not a retest run \(its run name does not start with `e2e · retest `\)/],
  ['no later retest exists', () => {}, {}, /no later retest run for a delivery was found created after 2026-11-27T09:00:00Z/],
  ['later retests cannot be read', () => gh.deny.set('runs', 502), {}, /later retest runs could not be read: GitHub GET .* returned 502/],
  ['the run cannot be read', () => gh.deny.set('run', 502), { title: undefined }, /later retest runs could not be read: GitHub GET .* returned 502/],
];

for (const [name, arrange, over, missing] of filedAnyway) {
  test(`a cancelled job is filed, naming the missing condition, when ${name}`, async () => {
    setJob('report', { conclusion: 'cancelled' });
    arrange();
    await run('write', over);
    assert.deepEqual(titles(), ['Job failed: report']);
    assert.match(issues()[0]?.body ?? '', new RegExp(`Cancelled but filed: ${missing.source}`));
    const line = lines.find((l) => l.reason === 'filing-cancelled');
    assert.ok(line && line.reason === 'filing-cancelled');
    assert.match(line.missing, missing);
  });
}

test('a cancelled leg with a malformed artifact follows the same rules, reading each thing once', async () => {
  setJob('report', { conclusion: 'cancelled' });
  setJob('run (ubuntu-24.04)', { conclusion: 'cancelled' });
  upload(UBUNTU, 'nonsense');
  gh.runs = [later];
  await run('write', { title: undefined });
  assert.deepEqual(gh.writes, []);
  assert.equal(laterReads().length, 1);
  assert.equal(runReads().length, 1);
  assert.equal(lines.filter((l) => l.reason === 'filing-not-filed').length, 2);
});

test('a run read without a title is not a retest', async () => {
  setJob('report', { conclusion: 'cancelled' });
  gh.title = undefined;
  await run('log', { title: undefined });
  assert.ok(lines.some((l) => l.reason === 'filing-cancelled' && l.missing.startsWith('not a retest run')));
});

test('a job that was not cancelled is filed without a note or any read about retests', async () => {
  for (const conclusion of ['failure', 'timed_out', 'success']) {
    gh = new FakeActions();
    lines = [];
    setJob('report', { conclusion });
    gh.runs = [later];
    await run('write', { title: undefined });
    assert.deepEqual(titles(), ['Job failed: report'], conclusion);
    assert.equal(laterReads().length + runReads().length, 0);
    assert.ok(!lines.some((l) => l.reason === 'filing-cancelled'));
  }
});

test('log mode writes and reads no Issue, and logs each artifact, skipped job and request', async () => {
  upload(UBUNTU, legDoc([scenario(['linux'])]));
  upload(WINDOWS, 'nonsense');
  setJob('report', { conclusion: 'cancelled' });
  setJob('run (windows-2025)', { conclusion: 'failure' });
  gh.runs = [later];
  await run('log');
  assert.deepEqual(gh.writes, []);
  assert.deepEqual(gh.reads, []);
  assert.deepEqual(lines, [
    { reason: 'filing-artifact', artifact: UBUNTU, state: 'usable', problem: null, requests: 1 },
    { reason: 'filing-artifact', artifact: WINDOWS, state: 'unusable', problem: 'the file is not valid JSON', requests: 0 },
    { reason: 'filing-artifact', artifact: 'requests', state: 'missing', problem: 'missing', requests: 0 },
    {
      reason: 'filing-not-filed',
      note: 'not filed: interrupted by a delivery',
      artifact: 'requests',
      job: 'report',
      laterRun: 600,
    },
    { reason: 'filing-would-file', artifact: UBUNTU, title: 'Scenario failed: a', platforms: ['linux'] },
    { reason: 'filing-would-file', artifact: WINDOWS, title: 'Job failed: run (windows-2025)', platforms: [] },
  ]);
});

test('a decision line carries no reason', async () => {
  gh.deny.set(`GET /repos/${E2E}/issues`, 502);
  await run();
  assert.deepEqual(lines.at(-1), {
    reason: 'filing-decision',
    artifact: 'requests',
    title: 'Job failed: report',
    decision: 'failed',
    number: null,
    notAssignable: null,
  });
});

test('the later retest is the earliest other retest created strictly after the start, ties to the lowest id', async () => {
  const at = (id: number, created_at: string | undefined, display_title = RETEST) => ({ id, created_at, display_title });
  const find = () => laterRetest(gh, E2E, RUN, SINCE);
  gh.runs = [
    at(RUN, '2026-11-27T09:01:00Z'),
    at(601, SINCE),
    at(602, BEFORE),
    at(603, 'not a time'),
    at(604, undefined),
    at(605, '2026-11-27T09:02:00Z', 'e2e · manual'),
    { id: 'x', display_title: RETEST, created_at: '2026-11-27T09:02:00Z' },
  ];
  assert.equal(await find(), null);
  gh.runs.push(at(900, '2026-11-27T09:30:00Z'), at(800, '2026-11-27T09:20:00Z'), at(700, '2026-11-27T09:20:00Z'));
  gh.runs.push(at(750, '2026-11-27T09:20:00Z'), at(950, '2026-11-27T09:40:00Z'));
  assert.equal(await find(), 700);
  assert.equal(
    gh.calls.at(-1),
    `${RUNS}?event=repository_dispatch&created=${encodeURIComponent(`>=${SINCE}`)}`,
  );
});

test('every page of later runs is read', async () => {
  const run = (id: number, minute: string) => ({ id, display_title: RETEST, created_at: `2026-11-27T09:${minute}:00Z` });
  const pages = [Array.from({ length: 100 }, (_, i) => run(1000 + i, '30')), [run(2000, '10')]];
  const urls: string[] = [];
  mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    return Response.json({ workflow_runs: pages[urls.length - 1] });
  });
  assert.equal(await laterRetest(filingClient('token'), E2E, RUN, SINCE), 2000);
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get('page')), ['1', '2']);
  mock.restoreAll();
});

test('a client that cannot be had fails the reads about a cancelled job instead of being filed as missing', async () => {
  const failing = () => Promise.reject(new Error('no token'));
  const reads = [{ name: 'requests', job: job('report', { conclusion: 'cancelled' }), state: 'unusable' as const, problem: 'bad zip' }];
  const filing = { client: failing, repository: E2E, run: { id: RUN, attempt: 1, since: SINCE, url: 'u' }, owed: true, log: () => {} };
  await assert.rejects(failedJobs(filing, reads), /no token/);
  // A job that was not cancelled needs no client.
  const batch = await failedJobs(filing, [{ ...reads[0] as (typeof reads)[0], job: job('report') }]);
  assert.equal(batch.entries.length, 1);
});
