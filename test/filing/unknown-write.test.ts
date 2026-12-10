/*
 * Writes whose outcome is unknown, or that GitHub is slow to show: a request or a comment is
 * filed once.
 */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { filingClient } from '../../src/filing/client.ts';
import { create } from '../../src/filing/write.ts';
import { FakeGate } from './fake.ts';
import { runMarker } from './helpers.ts';
import { doc, drain, handoff, hub, jobOf, logs, plain, REPO, RUN, stored, titles, twoFiles, upload } from './job-helpers.ts';

const ISSUES = `/repos/${REPO}/issues`;

const decisions = () => logs().filter((l) => l.reason === 'filing-decision').map((l) => [l.title, l.decision, l.number]);
const posts = () => hub.calls.filter((c) => c.startsWith(`POST ${ISSUES}`));
const byNumber = () => hub.calls.filter((c) => new RegExp(`^GET ${ISSUES}/\\d+$`).test(c));

/** Answers the `n`-th write only after the client has given up, although GitHub applied it. */
function loseAnswer(n = 1): void {
  const original = hub.answer.bind(hub);
  let writes = 0;
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    const answered = await original(url, init);
    if (init.method === 'POST' && new URL(url).pathname.startsWith(ISSUES) && ++writes === n) {
      throw new DOMException('slow', 'TimeoutError');
    }
    return answered;
  });
}

/** The lists of what changed since the run started do not show anything yet. */
function lagSinceLists(): void {
  const original = hub.answer.bind(hub);
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    const answered = await original(url, init);
    return init.method === 'GET' && new URL(url).searchParams.has('since') ? Response.json([]) : answered;
  });
}

/** A run that files one request, in a repository with `existing` closed Issues. */
function oneRequest(existing = 0): FakeGate {
  hub.jobs = { jobs: [jobOf()] };
  upload('requests', doc([plain('slow')]));
  const gate = (hub.gate = new FakeGate());
  for (let i = 0; i < existing; i += 1) gate.addIssue(REPO, { title: `old ${i}`, state: 'closed' });
  return gate;
}

async function run(): Promise<void> {
  await handoff();
  await drain(80);
  assert.equal(stored('job')?.status, 'finished');
}

test('a create without an answer that the since list does not show is found on the newest page', async () => {
  const gate = oneRequest(3);
  lagSinceLists();
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions(), [['slow', 'created', 4]]);
  assert.equal(gate.repo(REPO).length, 4);
  // Only the read-back reads the Issue by number: no walk was needed.
  assert.deepEqual(byNumber(), [`GET ${ISSUES}/4`]);
});

test('a create that no list shows yet is found by number, past pull requests and deleted Issues', async () => {
  const gate = oneRequest(12);
  const original = hub.answer.bind(hub);
  // The Issue's number turns out to be 15: 13 was deleted and 14 is a pull request.
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    if (init.method === 'POST' && new URL(url).pathname === ISSUES) {
      gate.addIssue(REPO, { title: 'gone' });
      gate.addIssue(REPO, { title: 'slow', pull_request: true });
      for (const n of [13, 14, 15]) gate.unlisted.add(`${REPO}#${n}`);
      hub.override.set(`GET ${ISSUES}/13`, () => Response.json({}, { status: 410 }));
    }
    return original(url, init);
  });
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions(), [['slow', 'created', 15]]);
  assert.deepEqual(byNumber().slice(-4), [13, 14, 15, 15].map((n) => `GET ${ISSUES}/${n}`));
});

test('a create in a repository whose lists are empty is found from the first number', async () => {
  const gate = oneRequest();
  gate.unlisted.add(`${REPO}#1`);
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions(), [['slow', 'created', 1]]);
});

test('a create that no read shows is failed and not sent again', async () => {
  const gate = oneRequest();
  // Neither list shows it, and its number answers 404, as a gap would.
  gate.unlisted.add(`${REPO}#1`);
  hub.override.set(`GET ${ISSUES}/1`, () => Response.json({}, { status: 404 }));
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions(), [['slow', 'failed', null]]);
  assert.equal(gate.repo(REPO).length, 1);
});

test('a walk that cannot be read gives the create up without another send', async () => {
  const gate = oneRequest();
  gate.unlisted.add(`${REPO}#1`);
  hub.override.set(`GET ${ISSUES}/1`, () => Response.json({}, { status: 500 }));
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions(), [['slow', 'failed', null]]);
});

test('the walk reads at most ten numbers', async () => {
  const gate = oneRequest();
  gate.unlisted.add(`${REPO}#1`);
  for (let n = 1; n <= 11; n += 1) hub.override.set(`GET ${ISSUES}/${n}`, () => Response.json({}, { status: 410 }));
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions(), [['slow', 'failed', null]]);
  // Each 410 is attempted four times, as any read.
  assert.equal(new Set(byNumber()).size, 10);
});

test('a create found after a lost answer is not filed again by a later batch of the run', async () => {
  twoFiles();
  const gate = (hub.gate = new FakeGate());
  gate.unlisted.add(`${REPO}#2`);
  loseAnswer(2);
  await run();
  assert.deepEqual(gate.repo(REPO).map((i) => i.title), ['from the leg', 'shared', 'from the report']);
  assert.deepEqual(decisions().map((d) => d[1]), ['created', 'created', 'already filed', 'created']);
  assert.deepEqual(titles(), []);
});

test('a comment without an answer that the since list does not show is not posted again', async () => {
  const gate = oneRequest();
  gate.addIssue(REPO, { title: 'slow', labels: ['request'] });
  // The request is open already, so this run comments on it.
  hub.artifacts = { artifacts: [] };
  upload('requests', doc([{ ...plain('slow'), comment: 'again' }]));
  gate.unlistedComments.add(`${REPO}#1`);
  loseAnswer();
  await run();
  assert.equal(posts().length, 1);
  assert.deepEqual(decisions().map((d) => d[1]), ['failed']);
  assert.equal(gate.repo(REPO)[0]?.comments.length, 1);
});

test('a create that GitHub refused is sent again and succeeds', async () => {
  const gate = oneRequest();
  const original = hub.answer.bind(hub);
  let refused = 0;
  mock.method(hub, 'answer', async (url: string, init: RequestInit) => {
    if (init.method === 'POST' && new URL(url).pathname === ISSUES && refused++ === 0) {
      hub.calls.push(`POST ${ISSUES}`);
      return Response.json({}, { status: 403 });
    }
    return original(url, init);
  });
  await run();
  assert.equal(posts().length, 2);
  assert.deepEqual(decisions(), [['slow', 'created', 1]]);
  assert.equal(gate.repo(REPO).length, 1);
});

test('the one-pass client checks a create by the since list only', async () => {
  const reads: string[] = [];
  let sends = 0;
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') reads.push(new URL(url).search);
    else sends += 1;
    return init.method === 'GET' ? Response.json([]) : Response.json({}, { status: 502 });
  });
  const ctx = {
    gh: filingClient('a-token'),
    repository: REPO,
    assignee: 'taco3064',
    run: { marker: runMarker(String(RUN)), since: '2026-11-27T09:00:00Z' },
    known: new Map(),
  } as unknown as Parameters<typeof create>[0];
  await assert.rejects(create(ctx, plain('slow'), 'text'), /returned 502/);
  assert.equal(sends, 4);
  assert.equal(reads.length, 3);
  assert.ok(reads.every((search) => search.includes('since=')));
});
