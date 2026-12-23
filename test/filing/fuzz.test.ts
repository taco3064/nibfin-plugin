/*
 * Fuzz tests of the readers of an e2e run's requests files: whatever the file holds, the answer is
 * a read file or a problem text, never an exception.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as fc from 'fast-check';

import { parseRequestsFile, runMarker } from '../../src/filing/e2e-run.ts';
import { parseList } from '../../src/filing/list.ts';

const RUN = { seed: 172, numRuns: 300 } as const;
const marker = (id: number, platform: string) => `<!-- nibfin-e2e:run ${id} leg ${platform} -->`;

const expectedArb = fc.record({
  runId: fc.integer({ min: 1, max: 99999 }),
  runAttempt: fc.integer({ min: 1, max: 5 }),
  leg: fc.boolean(),
});

const likely = <T>(good: fc.Arbitrary<T>, other: fc.Arbitrary<unknown>) =>
  fc.oneof({ weight: 5, arbitrary: good }, { weight: 1, arbitrary: other }) as fc.Arbitrary<T>;

const textArb = fc.oneof(fc.string(), fc.constantFrom('a', 'a\nb', ' a ', ''), fc.string({ minLength: 250, maxLength: 260 }));

const subsets = (items: string[]): string[][] =>
  items.reduce<string[][]>((out, item) => [...out, ...out.map((s) => [...s, item]), [item]], []);

const legsArb = (runId: number) => fc.uniqueArray(likely(fc.constantFrom('linux', 'macos', 'win'), fc.constantFrom('a b', '')), { maxLength: 3 }).chain((platforms) =>
  fc.record({
    platforms: fc.constant(platforms),
    markers: likely(
      fc.constant(Object.fromEntries(platforms.map((p) => [p, marker(runId, p)]))),
      fc.constant(Object.fromEntries(platforms.map((p) => [p, marker(runId + 1, p)]))),
    ),
    texts: fc.oneof(
      { weight: 5, arbitrary: fc.constant(subsets(platforms).map((some) => ({ platforms: some, text: 'x' }))) },
      fc.constant(subsets(platforms).slice(1).map((some) => ({ platforms: some, text: 'x' }))),
      fc.constant(subsets(platforms).map((some) => ({ platforms: some.slice().reverse(), text: 1 }))),
    ),
  }));

const requestArb = (runId: number) => fc.record({
  title: likely(fc.constantFrom('a', 'Scenario failed: b'), fc.oneof(textArb, fc.jsonValue())),
  body: likely(fc.string(), fc.jsonValue()),
}, { requiredKeys: ['title', 'body'] }).chain((base) => fc.record({
  comment: fc.option(fc.oneof(fc.string(), fc.integer()), { nil: undefined }),
  assignee: fc.option(likely(fc.constant('alice'), textArb), { nil: undefined }),
  legs: fc.option(likely(legsArb(runId), fc.jsonValue()), { nil: undefined }),
}).map((extra) => ({ ...base, ...extra })));

const shapedArb = expectedArb.chain((expected) => fc.record({
  version: likely(fc.constant(1), fc.constantFrom(2, '1')),
  run: fc.record({
    id: likely(fc.constant(String(expected.runId)), fc.constantFrom(String(expected.runId + 1), expected.runId)),
    marker: likely(fc.constant(runMarker(expected.runId)), fc.constant(runMarker(expected.runId + 1))),
    attempt: likely(fc.constantFrom(1, expected.runAttempt), fc.constantFrom(expected.runAttempt + 1, 0, 1.5, '1')),
  }),
  leg: expected.leg
    ? likely(fc.record({ runner: fc.string() }), fc.oneof(fc.constant(null), fc.record({ runner: fc.integer() }), fc.jsonValue()))
    : likely(fc.constant(null), fc.jsonValue()),
  requests: likely(fc.array(requestArb(expected.runId), { maxLength: 3 }), fc.jsonValue()),
}).map((doc) => ({ expected, text: JSON.stringify(doc) })));

function assertParsed(result: ReturnType<typeof parseRequestsFile>) {
  if (result.ok) assert.equal(typeof result.file.marker, 'string');
  else assert.equal(typeof result.problem, 'string');
}

test('parseRequestsFile answers a file or a problem for any text', async () => {
  await fc.assert(fc.property(fc.string(), expectedArb, (text, expected) => {
    assertParsed(parseRequestsFile(text, expected));
  }), RUN);
});

test('parseRequestsFile answers a file or a problem for any JSON document', async () => {
  await fc.assert(fc.property(fc.jsonValue(), expectedArb, (doc, expected) => {
    assertParsed(parseRequestsFile(JSON.stringify(doc), expected));
  }), RUN);
});

test('parseRequestsFile answers a file or a problem for documents shaped like the format', async () => {
  let accepted = 0;
  await fc.assert(fc.property(shapedArb, ({ expected, text }) => {
    const result = parseRequestsFile(text, expected);
    assertParsed(result);
    if (result.ok) {
      accepted += 1;
      assert.equal(result.file.marker, runMarker(expected.runId));
    }
  }), RUN);
  assert.ok(accepted > 0);
});

test('parseRequestsFile reads a valid file of any run', async () => {
  await fc.assert(fc.property(expectedArb, (expected) => {
    const doc = {
      version: 1,
      run: { id: String(expected.runId), marker: runMarker(expected.runId), attempt: expected.runAttempt },
      leg: expected.leg ? { runner: 'ubuntu' } : null,
      requests: [{ title: 'a', body: 'b' }],
    };
    assert.deepEqual(parseRequestsFile(JSON.stringify(doc), expected), {
      ok: true,
      file: { marker: runMarker(expected.runId), requests: [{ title: 'a', body: 'b', comment: undefined, assignee: undefined }] },
    });
  }), RUN);
});

const entryArb = fc.record({
  title: fc.oneof(textArb, fc.string({ minLength: 254, maxLength: 258 }).map((s) => ` ${s} `), fc.jsonValue()),
  body: fc.oneof(fc.string(), fc.jsonValue()),
  assignee: fc.option(fc.oneof(textArb, fc.jsonValue()), { nil: undefined }),
  platform: fc.option(fc.oneof(fc.stringMatching(/^[A-Za-z0-9._-]{1,41}$/), fc.string(), fc.jsonValue()), { nil: undefined }),
  commentOn: fc.option(fc.oneof(
    fc.stringMatching(/^(\.|\.\.|[A-Za-z0-9_.-]{1,6})\/(\.|\.\.|[A-Za-z0-9_.-]{1,6})#[0-9]{1,11}$/),
    fc.string(),
    fc.jsonValue(),
  ), { nil: undefined }),
}, { requiredKeys: ['title', 'body'] });

function assertList(result: ReturnType<typeof parseList>) {
  if (result.ok) {
    for (const entry of result.entries) {
      assert.equal(entry.title, entry.title.trim());
      assert.ok(entry.title.length >= 1 && entry.title.length <= 256);
      assert.equal(typeof entry.body, 'string');
    }
  } else {
    assert.equal(typeof result.problem, 'string');
  }
}

test('parseList answers entries or a problem for any object', async () => {
  await fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (doc) => {
    assertList(parseList(doc));
  }), RUN);
});

test('parseList answers entries or a problem for lists shaped like the format', async () => {
  let accepted = 0;
  await fc.assert(fc.property(fc.array(fc.oneof(entryArb, fc.jsonValue()), { maxLength: 4 }), (requests) => {
    const result = parseList({ version: 2, requests });
    assertList(result);
    if (result.ok) accepted += 1;
  }), RUN);
  assert.ok(accepted > 0);
});
