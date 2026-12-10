import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FilingClient } from '../../src/filing/client.ts';
import type { E2eLine, Job } from '../../src/filing/e2e-run.ts';
import { listFailure, MAX_PLATFORMS, mergeLists, parseList, type ListEntry, type ListFailure } from '../../src/filing/list.ts';
import { legText } from '../../src/filing/write.ts';

const SECRET = 'text-from-the-file';
const good = { title: 'T', body: 'B' };
const problemOf = (entry: unknown) => {
  const parsed = parseList({ requests: [entry] });
  return parsed.ok ? null : parsed.problem;
};

test('every field of an entry is read, and unknown ones are ignored', () => {
  const entry = { title: '  T  ', body: '', assignee: 'octocat', commentOn: 'o/r.x#12', platform: 'linux-24.04', extra: 1 };
  assert.deepEqual(parseList({ version: 2, requests: [entry] }), {
    ok: true,
    entries: [{
      title: 'T',
      body: '',
      assignee: 'octocat',
      commentOn: { repository: 'o/r.x', number: 12 },
      platform: 'linux-24.04',
    }],
  });
});

test('an unusable field refuses the whole list, naming the field and quoting nothing', () => {
  const cases: [unknown, RegExp][] = [
    [SECRET, /^requests\[0\] is not an object$/],
    [{ body: 'B' }, /title/],
    [{ title: `${SECRET}\nx`, body: 'B' }, /title/],
    [{ title: '   ', body: 'B' }, /title/],
    [{ title: 'x'.repeat(257), body: 'B' }, /title/],
    [{ title: 'T' }, /body/],
    [{ ...good, assignee: `${SECRET}\n` }, /assignee/],
    [{ ...good, assignee: '' }, /assignee/],
    ...['o/r', 'r#1', 'o/r#0', 'o/r#12345678901', '../r#1', 'o/.#1', 5, `${SECRET}/r#x`]
      .map((commentOn): [unknown, RegExp] => [{ ...good, commentOn }, /commentOn/]),
    ...['', 'a b', 'a>b', 'x'.repeat(41), 3].map((platform): [unknown, RegExp] => [{ ...good, platform }, /platform/]),
  ];
  for (const [entry, expected] of cases) {
    const problem = problemOf(entry) as string;
    assert.match(problem, expected, JSON.stringify(entry));
    assert.ok(!problem.includes(SECRET));
  }
  assert.deepEqual(parseList({ requests: {} }), { ok: false, problem: 'requests is not a list' });
  assert.equal(problemOf(good), null);
});

const entry = (title: string, platform?: string, body = `${title} ${platform}`): ListEntry => ({ title, body, platform });

test('entries of one title with different platforms across lists become one subject with sections', () => {
  const lines: E2eLine[] = [];
  const merged = mergeLists(
    [
      { artifact: 'requests-a', entries: [{ ...entry('T', 'linux'), assignee: 'ann', commentOn: { repository: 'o/r', number: 3 } }] },
      { artifact: 'requests-b', entries: [entry('T', 'macos'), entry('U')] },
    ],
    7,
    (line) => lines.push(line),
  );
  assert.equal(merged.length, 2);
  const { artifact, subject } = merged[0] as (typeof merged)[number];
  assert.equal(artifact, 'requests-a');
  assert.equal(subject.assignee, 'ann');
  assert.deepEqual(subject.commentOn, { repository: 'o/r', number: 3, marker: '<!-- nibfin-plus:run 7 entry "T" -->' });
  assert.deepEqual(subject.legs?.platforms, ['linux', 'macos']);
  assert.deepEqual(subject.legs?.markers.macos, '<!-- nibfin-plus:run 7 leg macos -->');
  assert.equal(legText(subject.legs as NonNullable<typeof subject.legs>, ['linux', 'macos']), '### linux\n\nT linux\n\n### macos\n\nT macos');
  assert.equal(merged[1]?.subject.legs, undefined);
  assert.deepEqual(lines, []);
});

test('duplicates and platforms over the limit are dropped and logged', () => {
  const lines: E2eLine[] = [];
  const many = Array.from({ length: MAX_PLATFORMS + 1 }, (_, i) => entry('many', `p${i}`));
  const merged = mergeLists(
    [{
      artifact: 'requests',
      entries: [entry('plain'), entry('plain', 'linux'), entry('plain'), entry('leg', 'linux'), entry('leg', 'linux'), entry('leg'), ...many],
    }],
    7,
    (line) => lines.push(line),
  );
  assert.deepEqual(merged.map(({ subject }) => subject.legs?.platforms.length), [undefined, 1, MAX_PLATFORMS]);
  assert.deepEqual(
    lines.map((line) => line.reason === 'filing-entry-dropped' && [line.title, line.platform]),
    [['plain', 'linux'], ['plain', null], ['leg', 'linux'], ['leg', null], ['many', `p${MAX_PLATFORMS}`]],
  );
});

test('a title cannot end the marker built from it', () => {
  const [{ subject } = { subject: undefined }] = mergeLists(
    [{ artifact: 'requests', entries: [{ title: 'a --> b', body: '', commentOn: { repository: 'o/r', number: 1 } }] }],
    1,
    () => {},
  );
  assert.equal(subject?.commentOn?.marker.indexOf('-->'), (subject?.commentOn?.marker.length ?? 0) - 3);
});

const SINCE = '2026-11-27T09:00:00Z';

function failure(over: Partial<ListFailure> & { runs?: unknown[] | Error } = {}) {
  const lines: E2eLine[] = [];
  const paths: string[] = [];
  const client = {
    list: async (path: string) => {
      paths.push(path);
      if (over.runs instanceof Error) throw over.runs;
      return over.runs ?? [];
    },
  } as unknown as FilingClient;
  const result = listFailure({
    client: async () => client,
    repository: 'o/r',
    workflow: 'ci.yml',
    run: { id: 5, attempt: 2, since: SINCE, url: 'https://run.example' },
    usable: false,
    problems: [],
    jobs: [],
    log: (line) => lines.push(line),
    ...over,
  });
  return { result, lines, paths };
}

const failed: Job = {
  name: 'build',
  conclusion: 'failure',
  html_url: 'https://job.example',
  steps: [{ name: 'ok', conclusion: 'success' }, { name: 'compile', conclusion: 'failure' }, {}],
};

test('a failed run without a list gets one request naming its jobs and steps', async () => {
  const got = await failure({ jobs: [failed, { conclusion: null }] }).result;
  assert.equal(got?.subject.title, 'Job failed: ci.yml');
  const body = got?.subject.body ?? '';
  for (const part of ['https://run.example', 'attempt 2', 'uploaded no list', 'https://job.example', 'compile: failure', 'unnamed step: no conclusion', 'unnamed job', 'no link']) {
    assert.ok(body.includes(part), part);
  }
  assert.ok(!body.includes('ok: success'));
});

test('an unusable list is reported even when another list was used or every job succeeded', async () => {
  const got = await failure({ usable: true, problems: [{ artifact: 'requests', problem: 'bad zip' }] }).result;
  assert.match(got?.subject.body ?? '', /artifact requests: bad zip/);
});

test('nothing is filed without a problem when a list was used or no job failed', async () => {
  assert.equal(await failure({ usable: true, jobs: [failed] }).result, null);
  assert.equal(await failure().result, null);
});

test('a cancelled run that a newer run of the workflow followed files nothing', async () => {
  const runs = [
    { id: 5, created_at: '2026-11-27T09:30:00Z' },
    { created_at: '2026-11-27T09:30:00Z' },
    { id: 4, created_at: '2026-11-27T08:00:00Z' },
    { id: 9 },
    { id: 8, created_at: '2026-11-27T09:40:00Z' },
    { id: 7, created_at: '2026-11-27T09:10:00Z' },
  ];
  const { result, lines, paths } = failure({ jobs: [{ conclusion: 'cancelled' }], runs });
  assert.equal(await result, null);
  assert.deepEqual(paths, [`/repos/o/r/actions/workflows/ci.yml/runs?created=${encodeURIComponent(`>=${SINCE}`)}`]);
  assert.deepEqual(lines, [
    { reason: 'filing-not-filed', note: 'not filed: interrupted by a newer run', artifact: 'ci.yml', job: 'unnamed job', laterRun: 7 },
  ]);
});

test('a cancelled run without a newer run, or whose later runs cannot be read, is filed and says so', async () => {
  const jobs: Job[] = [{ name: 'build', conclusion: 'cancelled' }];
  const none = failure({ jobs });
  assert.match((await none.result)?.subject.body ?? '', /Cancelled but filed: no later run/);
  assert.equal(none.lines[0]?.reason, 'filing-cancelled');
  const broken = failure({ jobs: [{ conclusion: 'cancelled' }], runs: new Error('boom') });
  assert.match((await broken.result)?.subject.body ?? '', /could not be read: boom/);
});
