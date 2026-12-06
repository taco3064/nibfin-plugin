import assert from 'node:assert/strict';
import { beforeEach, mock, test, type Mock } from 'node:test';

import { CallFailed } from '../../src/filing/client.ts';
import { journaledClient, MAX_SENDS, project, type Halt, type JournalEntry } from '../../src/filing/journal.ts';

const SECRET = 'a-response-body-that-must-not-be-kept';
const answers: (() => Response)[] = [];
let sent: { method: string; path: string; body: unknown }[];
let fetchMock: Mock<(url: string, init: RequestInit) => Promise<Response>>;

beforeEach(() => {
  mock.restoreAll();
  answers.length = 0;
  sent = [];
  fetchMock = mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    sent.push({ method: init.method as string, path: new URL(url).pathname, body: init.body === undefined ? undefined : JSON.parse(init.body as string) });
    return (answers.shift() ?? (() => Response.json({}, { status: 500 })))();
  });
});

const ok = (data: unknown, status = 200) => () => Response.json(data, { status });
const bad = (status = 502) => () => Response.json({ message: SECRET }, { status });

function make(over: { budget?: number; journal?: JournalEntry[]; token?: () => Promise<string>; persist?: () => Promise<void> } = {}) {
  const journal = over.journal ?? [];
  const saved: string[] = [];
  const { client, halted } = journaledClient({
    token: over.token ?? (async () => 'a-token'),
    journal,
    budget: over.budget ?? 8,
    persist: over.persist ?? (async () => {
      saved.push(JSON.stringify(journal));
    }),
  });
  /** What a call does: its result, or the signal that ended the unit. */
  const run = <T>(call: Promise<T>) => Promise.race([call.then((value) => ({ value })), halted]) as Promise<{ value: T } | Halt>;
  return { client, halted, journal, saved, run };
}

test('a live read is recorded as the trimmed answer, which a replay returns without a fetch', async () => {
  const issue = { number: 3, title: 't', state: 'open', body: 'x\n<!-- marker -->\nOrigin: https://github.com/a/b/issues/1', created_at: 'now', user: { login: 'someone' }, labels: [{ name: 'request', color: 'red' }], pull_request: { url: 'u' } };
  answers.push(ok([issue]));
  const first = make();
  const live = await first.client.rest('GET', '/repos/a/b/issues');
  assert.deepEqual(live, {
    status: 200,
    data: [{ number: 3, title: 't', state: 'open', body: '<!-- marker -->\nOrigin: https://github.com/a/b/issues/1', labels: [{ name: 'request' }], pull_request: true }],
  });
  assert.equal(first.journal.length, 1);
  assert.ok(!JSON.stringify(first.journal).includes('someone'));

  const again = make({ journal: structuredClone(first.journal), token: async () => assert.fail('a replay needs no token') });
  assert.deepEqual(await again.client.rest('GET', '/repos/a/b/issues'), live);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('a read that failed is replayed as the same failure, without the response body', async () => {
  answers.push(bad(), bad(), bad(), bad());
  const first = make();
  await assert.rejects(first.client.rest('GET', '/repos/a/b/issues/1'), (error: Error) => {
    assert.ok(error instanceof CallFailed);
    assert.equal(error.message, 'GitHub GET /repos/a/b/issues/1 returned 502');
    return true;
  });
  assert.ok(!JSON.stringify(first.journal).includes(SECRET));
  const again = make({ journal: first.journal });
  await assert.rejects(again.client.rest('GET', '/repos/a/b/issues/1'), /returned 502/);
  assert.equal(fetchMock.mock.callCount(), 4);
});

test('when the budget is spent, the unit is suspended and the call never settles', async () => {
  answers.push(ok({ n: 1 }));
  const { client, run } = make({ budget: 1 });
  assert.deepEqual(await run(client.rest('GET', '/one')), { value: { status: 200, data: {} } });
  assert.deepEqual(await run(client.rest('GET', '/two')), { halt: 'suspended' });
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('a replayed call costs nothing from the budget', async () => {
  answers.push(ok([]), ok([]));
  const first = make({ budget: 2 });
  await first.client.rest('GET', '/one');
  await first.client.rest('GET', '/two');
  answers.push(ok([]));
  const again = make({ budget: 1, journal: first.journal });
  await again.client.rest('GET', '/one');
  await again.client.rest('GET', '/two');
  assert.deepEqual(await again.run(again.client.rest('GET', '/three')), { value: { status: 200, data: [] } });
});

test('a call that differs from the recorded one is a mismatch', async () => {
  answers.push(ok([]));
  const first = make();
  await first.client.rest('GET', '/one');
  for (const [method, path] of [['GET', '/other'], ['POST', '/one']] as const) {
    const again = make({ journal: structuredClone(first.journal) });
    assert.deepEqual(await again.run(again.client.rest(method, path)), { halt: 'mismatch' });
  }
});

test('a token that cannot be minted ends the unit with the error, for a read and for a write', async () => {
  const failure = new Error('no token');
  const fails = async (): Promise<never> => {
    throw failure;
  };
  const read = make({ token: fails });
  assert.deepEqual(await read.run(read.client.rest('GET', '/one')), { halt: 'error', error: failure });
  const write = make({ token: fails });
  assert.deepEqual(await write.run(write.client.rest('POST', '/one', {}, async () => undefined)), { halt: 'error', error: failure });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('a write is saved as pending before its single send, then recorded', async () => {
  answers.push(ok({ number: 9, title: 'made' }, 201));
  const { client, journal, saved } = make();
  const done = await client.rest<{ number: number }>('POST', '/repos/a/b/issues', { title: 'made' }, async () => assert.fail('nothing was sent before'));
  assert.deepEqual(done, { status: 201, data: { number: 9, title: 'made' } });
  assert.deepEqual(JSON.parse(saved[0] as string), [{ method: 'POST', path: '/repos/a/b/issues', kind: 'pending', sends: 1, status: null }]);
  assert.deepEqual(journal, [{ method: 'POST', path: '/repos/a/b/issues', kind: 'done', status: 201, data: { number: 9, title: 'made' } }]);
  assert.deepEqual(sent, [{ method: 'POST', path: '/repos/a/b/issues', body: { title: 'made' } }]);

  // A replay of the recorded write sends and reads nothing.
  const again = make({ journal });
  assert.deepEqual(await again.client.rest('POST', '/repos/a/b/issues', { title: 'made' }, async () => assert.fail('read')), done);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('after a failed send the earlier send is looked for before another is made', async () => {
  answers.push(bad(503), ok([]));
  const { client, journal } = make();
  const found = { number: 4, title: 'made' };
  const result = await client.rest('POST', '/w', {}, async () => (await client.list('/r?x=1'), found));
  assert.deepEqual(result, { status: 503, data: found });
  // The read of the check is gone from the journal; only the write's outcome stays.
  assert.deepEqual(journal, [{ method: 'POST', path: '/w', kind: 'done', status: 503, data: found }]);
  assert.equal(sent.filter((s) => s.method === 'POST').length, 1);
});

test('a send is repeated while its effect is not found, at most four times, then the write fails with the last status', async () => {
  answers.push(bad(500), bad(502), bad(503), bad(504));
  const { client, journal, saved } = make({ budget: 20 });
  let checks = 0;
  await assert.rejects(
    client.rest('POST', '/w', {}, async () => {
      checks += 1;
      return undefined;
    }),
    (error: Error) => error instanceof CallFailed && error.failure.status === 504 && /returned 504/.test(error.message),
  );
  assert.equal(sent.length, MAX_SENDS);
  assert.equal(checks, MAX_SENDS);
  assert.deepEqual(journal.map((e) => e.kind), ['failed']);
  assert.deepEqual(saved.map((s) => (JSON.parse(s) as { sends: number }[])[0]?.sends), [1, 2, 3, 4]);
});

test('a check that cannot be read gives the write up with the last status', async () => {
  answers.push(bad(500));
  const { client } = make();
  await assert.rejects(
    client.rest('POST', '/w', {}, async () => { throw new Error('read failed'); }),
    (error: Error) => error instanceof CallFailed && error.failure.status === 500,
  );
  assert.equal(sent.length, 1);
});

test('a pending write found on replay is looked for first, and sent again only if it has no effect', async () => {
  const pending = (sends: number): JournalEntry => ({ method: 'POST', path: '/w', kind: 'pending', sends, status: null });
  const found = make({ journal: [pending(1)] });
  assert.deepEqual(await found.client.rest('POST', '/w', {}, async () => ({ number: 5 })), { status: 200, data: { number: 5 } });
  assert.equal(fetchMock.mock.callCount(), 0);

  answers.push(ok({ number: 6 }, 201));
  const none = make({ journal: [pending(1)] });
  assert.deepEqual(await none.client.rest('POST', '/w', {}, async () => undefined), { status: 201, data: { number: 6 } });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(none.saved.map((s) => (JSON.parse(s) as { sends: number }[])[0]?.sends), [2]);
});

test('the reads of an earlier check are replayed, and dropped once another send begins', async () => {
  const journal: JournalEntry[] = [
    { method: 'POST', path: '/w', kind: 'pending', sends: 1, status: null },
    { method: 'GET', path: '/check', kind: 'done', status: 200, data: [] },
  ];
  answers.push(ok({ number: 8 }, 201));
  const { client, saved } = make({ journal });
  const check = async () => ((await client.rest<unknown[]>('GET', '/check')).data.length ? {} : undefined);
  assert.deepEqual(await client.rest('POST', '/w', {}, check), { status: 201, data: { number: 8 } });
  assert.deepEqual(sent.map((c) => c.path), ['/w']);
  // The saved journal before the second send no longer holds the read that came before it.
  assert.deepEqual(JSON.parse(saved[0] as string), [{ method: 'POST', path: '/w', kind: 'pending', sends: 2, status: null }]);
  assert.equal(journal.length, 1);
});

test('a write that cannot be saved ends the unit before anything is sent', async () => {
  const failure = new Error('storage');
  const { client, run } = make({
    persist: async () => {
      throw failure;
    },
  });
  assert.deepEqual(await run(client.rest('POST', '/w', {}, async () => undefined)), { halt: 'error', error: failure });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('with the budget spent before a send, nothing is sent and the write stays unrecorded', async () => {
  const { client, run, journal } = make({ budget: 0 });
  assert.deepEqual(await run(client.rest('POST', '/w', {}, async () => undefined)), { halt: 'suspended' });
  assert.deepEqual(journal, []);
});

test('a list is read page by page through the journal, and takes no wrapper key', async () => {
  answers.push(ok(Array.from({ length: 100 }, (_, i) => ({ number: i }))), ok([{ number: 100 }]));
  const { client, journal } = make();
  assert.equal((await client.list('/l')).length, 101);
  assert.deepEqual(journal.map((e) => e.path), ['/l?per_page=100&page=1', '/l?per_page=100&page=2']);
  assert.throws(() => client.list('/l', 'items'), /plain array/);
});

test('the trimmed answer keeps only what filing reads, and trimming it again changes nothing', () => {
  const event = {
    event: 'cross-referenced',
    actor: { login: 'x' },
    source: {
      type: 'issue',
      issue: { number: 2, body: 'a\n  Origin: https://github.com/o/r/issues/1  \nb', repository: { full_name: 'o/r', private: false, owner: { login: 'o' }, id: 1 }, user: {} },
    },
  };
  const trimmed = project([event, null, 'text', 3, { assignees: [{ login: 'me', id: 1 }], body: null, pull_request: null }]);
  assert.deepEqual(trimmed, [
    {
      event: 'cross-referenced',
      source: { type: 'issue', issue: { number: 2, body: '  Origin: https://github.com/o/r/issues/1  ', repository: { full_name: 'o/r', private: false, owner: { login: 'o' } } } },
    },
    null,
    'text',
    3,
    { assignees: [{ login: 'me' }], body: null, pull_request: false },
  ]);
  assert.deepEqual(project(trimmed), trimmed);
});
