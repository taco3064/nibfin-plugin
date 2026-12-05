import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { filingClient } from '../../src/filing/client.ts';
import { githubRequest } from '../../src/github/app.ts';

const TOKEN = 'test-installation-token';
const SECRET_BODY = 'text-only-found-in-bodies';

type Answer = () => Response;

const json = (status: number, data: unknown): Answer => () => Response.json(data, { status });
const failure = json(502, { message: SECRET_BODY });
const unreachable: Answer = () => {
  throw new TypeError(`fetch failed: ${SECRET_BODY}`);
};

let answers: Answer[];
type Sent = { method: string; url: string; headers: Headers; body: unknown };

let sent: Sent[];
const first = () => sent[0] as Sent;

/** A fake GitHub that gives the queued answers in turn, repeating the last one. */
beforeEach(() => {
  mock.restoreAll();
  answers = [];
  sent = [];
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    sent.push({ method: init.method as string, url, headers: new Headers(init.headers), body: init.body });
    return ((answers.length > 1 ? answers.shift() : answers[0]) as Answer)();
  });
});

const post = (applied?: () => Promise<unknown>) => filingClient(TOKEN).rest('POST', '/repos/o/r/issues', { a: 1 }, applied);

test('a call goes to the GitHub API with the token and returns its status and data', async () => {
  answers = [json(201, { number: 3 })];
  assert.deepEqual(await post(), { status: 201, data: { number: 3 } });
  assert.equal(first().url, 'https://api.github.com/repos/o/r/issues');
  assert.equal(first().headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.equal(first().body, '{"a":1}');
});

test('a call that always fails throws the call and status, without any body or token', async () => {
  for (const [answer, outcome] of [[failure, 'returned 502'], [unreachable, 'got no response']] as const) {
    sent = [];
    answers = [answer];
    await assert.rejects(post(), { message: `GitHub POST /repos/o/r/issues ${outcome}` });
    assert.equal(sent.length, 4);
  }
});

test('a list reads pages of 100 until a short one', async () => {
  const full = Array.from({ length: 100 }, (_, i) => i);
  answers = [json(200, full), json(200, full), json(200, [1])];
  assert.equal((await filingClient(TOKEN).list('/repos/o/r/issues')).length, 201);
  assert.deepEqual(sent.map((c) => new URL(c.url).search), [1, 2, 3].map((n) => `?per_page=100&page=${n}`));

  sent = [];
  answers = [json(200, [])];
  await filingClient(TOKEN).list('/repos/o/r/issues?state=all');
  assert.equal(new URL(first().url).search, '?state=all&per_page=100&page=1');
});

test('a list answer that is not an array throws', async () => {
  answers = [json(200, { message: SECRET_BODY })];
  await assert.rejects(filingClient(TOKEN).list('/repos/o/r/issues'), {
    message: 'GitHub GET /repos/o/r/issues: expected a list',
  });
});

test('applied is read only before a resend', async () => {
  answers = [json(201, {})];
  const applied = mock.fn(async () => undefined);
  await post(applied);
  assert.equal(applied.mock.callCount(), 0);
});

test('a write that applied finds is not resent', async () => {
  for (const [answer, status] of [[failure, 502], [unreachable, 200]] as const) {
    sent = [];
    answers = [answer];
    assert.deepEqual(await post(async () => ({ number: 9 })), { status, data: { number: 9 } });
    assert.equal(sent.length, 1);
  }
});

test('a write that applied does not find is resent', async () => {
  answers = [failure];
  const applied = mock.fn(async () => undefined);
  await assert.rejects(post(applied), /returned 502/);
  assert.equal(sent.length, 4);
  assert.equal(applied.mock.callCount(), 3);
});

test('a write is given up when applied throws, with the last status', async () => {
  answers = [failure];
  const result = await githubRequest({
    step: 'filing',
    method: 'POST',
    path: '/repos/o/r/issues',
    bearer: TOKEN,
    applied: async () => {
      throw new Error(SECRET_BODY);
    },
  });
  assert.deepEqual(result, { ok: false, reason: 'github-api-failed', step: 'filing', status: 502 });
  assert.equal(sent.length, 1);
});

test('a list wrapped in an object is read from the named field, page by page', async () => {
  const full = Array.from({ length: 100 }, (_, i) => i);
  answers = [json(200, { jobs: full }), json(200, { jobs: [1] })];
  assert.equal((await filingClient(TOKEN).list('/repos/o/r/jobs', 'jobs')).length, 101);
  for (const data of [null, [], { other: [] }]) {
    answers = [json(200, data)];
    await assert.rejects(filingClient(TOKEN).list('/repos/o/r/jobs', 'jobs'), /expected a list/);
  }
});
