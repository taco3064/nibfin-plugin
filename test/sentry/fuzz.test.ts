/*
 * Fuzz tests of the readers of Sentry's input: the connection form and the issue webhook. Whatever
 * arrives, the answer is a value, a problem or null, never an exception.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as fc from 'fast-check';

import { parseConnection, parseVerification } from '../../src/sentry/connection.ts';
import { buildPayload, MAX_TEXT } from '../../src/sentry/payload.ts';
import { webhookIssue } from './testing.ts';

const RUN = { seed: 172, numRuns: 400 } as const;

const FIELDS = ['organization', 'region', 'project', 'clientSecret', 'apiToken', 'workflow', 'sourceDir', 'siteBase'] as const;
const likely = <T>(good: fc.Arbitrary<T>, other: fc.Arbitrary<unknown>) =>
  fc.oneof({ weight: 5, arbitrary: good }, { weight: 1, arbitrary: other }) as fc.Arbitrary<T>;

const valueArb = fc.oneof(
  fc.string(),
  fc.constantFrom('', ' ', 'us', 'de', 'eu', 'acme', 'acme-1', 'Acme', 's3cret!', 'se cret', 'deploy.yml', 'deploy.yaml', 'a.yml.txt', 'web/src', '/web/src/', 'web//src', './web', 'web/../x', '..', '.', 'gh-nibfin', '/base/', 'a/b', ' padded '),
  fc.stringMatching(/^[a-z0-9_-]{95,105}$/),
  fc.stringMatching(/^[\x21-\x7e]{510,514}$/),
);
const formArb = fc.record(
  Object.fromEntries(FIELDS.map((name) => [name, valueArb])) as Record<(typeof FIELDS)[number], fc.Arbitrary<string>>,
  { requiredKeys: [] },
).map((fields) => new URLSearchParams(Object.entries(fields) as [string, string][]));

const goodForm = fc.record({
  organization: fc.constantFrom('acme', 'na-43k'),
  region: fc.constantFrom('us', 'de'),
  project: fc.constantFrom('web', 'web_1'),
  clientSecret: fc.constantFrom('s3cret!', 'x'.repeat(512)),
  apiToken: likely(fc.constantFrom('', 'tok'), valueArb),
  workflow: likely(fc.constantFrom('', 'deploy.yml', 'deploy.yaml'), valueArb),
  sourceDir: likely(fc.constantFrom('', 'web/src', '/web/src//'), valueArb),
  siteBase: likely(fc.constantFrom('', '/gh-nibfin/', 'base'), valueArb),
}).map((fields) => new URLSearchParams(Object.entries(fields)));

const forms = fc.oneof(
  formArb,
  goodForm,
  fc.string().map((text) => new URLSearchParams(text)),
  fc.array(fc.tuple(fc.oneof(fc.constantFrom(...FIELDS), fc.string()), fc.string())).map((pairs) => new URLSearchParams(pairs)),
);

test('parseConnection answers a value or a problem for any form', async () => {
  let accepted = 0;
  await fc.assert(fc.property(forms, (form) => {
    const result = parseConnection(form);
    if (result.ok) {
      accepted += 1;
      assert.ok(['us', 'de'].includes(result.value.region));
    } else {
      assert.equal(typeof result.problem, 'string');
    }
  }), RUN);
  assert.ok(accepted > 0);
});

test('parseVerification answers a value or a problem for any form', async () => {
  let withValue = 0;
  await fc.assert(fc.property(forms, (form) => {
    const result = parseVerification(form);
    if (!result.ok) assert.equal(typeof result.problem, 'string');
    else if (result.value) {
      withValue += 1;
      assert.equal(typeof result.value.workflow, 'string');
    }
  }), RUN);
  assert.ok(withValue > 0);
});

test('buildPayload answers an issue or null for any JSON', async () => {
  await fc.assert(fc.property(fc.jsonValue(), fc.jsonValue(), (action, issue) => {
    assert.equal(buildPayload(action, issue), null);
  }), RUN);
});

const numberish = fc.oneof(
  fc.stringMatching(/^[0-9]{1,22}$/),
  fc.nat(),
  fc.integer({ min: -5, max: -1 }),
  fc.constant(Number.MAX_SAFE_INTEGER * 2),
  fc.string(),
  fc.jsonValue(),
);
const small = likely(fc.nat({ max: 999 }), numberish);
const hostArb = fc.constantFrom('sentry.io', 'x.sentry.io', 'evil.io', 'sentry.io.evil.io', 'a:b@x.sentry.io', 'x.sentry.io:8443');
const stamp = likely(
  fc.oneof(
    fc.constantFrom('2026-11-27T01:02:03.456000Z', '2026-11-27T01:02:03+00:00'),
    fc.date({ min: new Date(0), max: new Date('2100-01-01') }).map((d) => d.toISOString()),
  ),
  fc.oneof(fc.constantFrom('2026-13-45T01:02:03Z', '2026-11-27 01:02:03Z', ''), fc.string()),
);
const overridesArb = fc.record({
  id: small,
  count: small,
  userCount: small,
  shortId: likely(fc.constantFrom('A-1', 'WEB-2F'), fc.oneof(fc.constantFrom('a-1', '-A', ''), fc.stringMatching(/^[A-Z0-9-]{60,66}$/), fc.string())),
  level: likely(fc.constantFrom('fatal', 'error', 'warning', 'info', 'debug', 'sample'), fc.oneof(fc.constant('ERROR'), fc.string(), fc.jsonValue())),
  title: fc.oneof(fc.string(), fc.string({ minLength: 500, maxLength: 530 }), fc.jsonValue()),
  culprit: fc.oneof(fc.string(), fc.string({ minLength: 500, maxLength: 530 }), fc.constant(undefined), fc.jsonValue()),
  permalink: likely(
    fc.constantFrom('sentry.io', 'x.sentry.io').map((host) => `https://${host}/issues/1/`),
    fc.oneof(
      hostArb.map((host) => `https://${host}/issues/1/`),
      fc.constantFrom('http://x.sentry.io/', 'https://x.sentry.io/a b', 'https://x.sentry.io/<>', 'nope'),
      fc.string(),
      fc.jsonValue(),
    ),
  ),
  firstSeen: stamp,
  lastSeen: stamp,
});

test('buildPayload answers an issue or null for issues shaped like the webhook', async () => {
  let accepted = 0;
  await fc.assert(fc.property(fc.oneof(fc.constantFrom('created', 'unresolved'), fc.string()), overridesArb, (action, over) => {
    const result = buildPayload(action, webhookIssue(over));
    if (!result) return;
    accepted += 1;
    assert.ok(Array.from(result.title).length <= MAX_TEXT);
    assert.ok(Array.from(result.culprit).length <= MAX_TEXT);
    assert.ok(Number.isSafeInteger(result.userCount) && result.userCount >= 0);
  }), RUN);
  assert.ok(accepted > 0);
});
