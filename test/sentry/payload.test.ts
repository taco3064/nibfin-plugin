/*
 * The cases of `dashboard/src/sentry-relay/file/payload.test.ts` of taco3064/gh-nibfin at commit
 * e8f3ed12a4f44f4963d2e8de210b39b9606621cb that concern what a webhook is turned into.
 */
import { deepEqual, equal, notEqual, ok } from 'node:assert/strict';
import { test } from 'node:test';

import { buildPayload, cap, digits, MAX_TEXT, TRUNCATED, type SentryIssue } from '../../src/sentry/payload.ts';
import { webhookIssue } from './testing.ts';

test('digits normalizes digit strings and non-negative safe integers', () => {
  equal(digits('42', 5), '42');
  equal(digits(42, 5), '42');
  equal(digits(0, 5), '0');
});

test('digits rejects negatives, fractions, other strings, long values and other types', () => {
  for (const v of [-1, 1.5, NaN, Infinity, 2 ** 53, '', '-1', '1.5', '1e3', ' 1', '0x1', '123456', null, undefined, true, {}, [1]]) {
    equal(digits(v, 5), null, String(v));
  }
});

test('picks only the eleven fields of the issue', () => {
  deepEqual(buildPayload('created', webhookIssue()), {
    id: '1234567890',
    shortId: 'NIBFIN-WEBSITE-1A',
    action: 'created',
    level: 'error',
    title: 'TypeError: Cannot read properties of undefined (reading \'map\')',
    culprit: 'renderDiagram(src/components/diagram)',
    permalink: 'https://na-43k.sentry.io/issues/1234567890/',
    count: '3',
    userCount: 2,
    firstSeen: '2026-11-27T01:02:03.456000Z',
    lastSeen: '2026-11-27T04:05:06.789000Z',
  });
});

test('gives the same result for numeric fields sent as strings or numbers', () => {
  const asStrings = buildPayload('created', webhookIssue({ id: '77', count: '9', userCount: '4' }));
  const asNumbers = buildPayload('created', webhookIssue({ id: 77, count: 9, userCount: 4 }));
  notEqual(asStrings, null);
  deepEqual(asStrings, asNumbers);
  deepEqual([asNumbers?.id, asNumbers?.count, asNumbers?.userCount], ['77', '9', 4]);
});

test('rejects malformed numeric fields', () => {
  const cases = [
    { id: -1 },
    { id: '12a' },
    { id: '1'.repeat(21) },
    { count: 1.5 },
    { count: null },
    { userCount: '-2' },
    { userCount: '9'.repeat(16) },
    { userCount: true },
  ];
  for (const bad of cases) equal(buildPayload('created', webhookIssue(bad)), null, JSON.stringify(bad));
});

test('rejects other malformed fields and actions', () => {
  const cases = [
    { shortId: 'lower-case' },
    { shortId: 7 },
    { level: 'loud' },
    { title: 3 },
    { culprit: 3 },
    { permalink: 'http://na-43k.sentry.io/x', web_url: undefined },
    { permalink: 'https://sentry.io.evil.example/x', web_url: undefined },
    { permalink: 'https://na-43k.sentry.io/a b', web_url: undefined },
    { permalink: 'https://na-43k.sentry.io/a>', web_url: undefined },
    { permalink: 'https://[', web_url: undefined },
    { permalink: 'https://user@sentry.io/x', web_url: undefined },
    { permalink: 'https://sentry.io:8443/x', web_url: undefined },
    { permalink: `https://sentry.io/${'a'.repeat(MAX_TEXT)}`, web_url: undefined },
    { permalink: undefined, web_url: undefined },
    { firstSeen: 'yesterday' },
    { firstSeen: '2026-13-99T04:05:06Z' },
    { lastSeen: '2026-11-27T04:05:06+08:00' },
  ];
  for (const bad of cases) equal(buildPayload('created', webhookIssue(bad)), null, JSON.stringify(bad));
  equal(buildPayload('resolved', webhookIssue()), null);
  equal(buildPayload('created', 'not an object'), null);
});

test('falls back to web_url and turns a missing culprit into an empty string', () => {
  const out = buildPayload('unresolved', webhookIssue({ permalink: undefined, culprit: null }));
  deepEqual([out?.action, out?.permalink, out?.culprit], ['unresolved', 'https://na-43k.sentry.io/issues/1234567890/?web', '']);
});

test('caps title and culprit', () => {
  const long = '`'.repeat(5000) + '🙂'.repeat(5000);
  const issue = buildPayload('created', webhookIssue({ title: long, culprit: long })) as SentryIssue;
  equal(Array.from(issue.title).length, MAX_TEXT);
  ok(issue.title.endsWith(TRUNCATED));
  equal(Array.from(issue.culprit).length, MAX_TEXT);
});

test('cap leaves short text alone', () => {
  equal(cap('short'), 'short');
});
