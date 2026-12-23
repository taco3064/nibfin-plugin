/*
 * Fuzz tests of the readers of GitHub's alert webhooks: whatever the payload holds, the answer is
 * one of the three deliveries, never an exception.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as fc from 'fast-check';

import { codeqlDelivery } from '../../src/alerts/codeql.ts';
import { dependabotDelivery } from '../../src/alerts/dependabot.ts';
import type { AlertDelivery } from '../../src/alerts/types.ts';
import { dependabotPayload, payload, sha } from './helpers.ts';

const RUN = { seed: 172, numRuns: 400 } as const;

function assertDelivery(delivery: AlertDelivery) {
  assert.ok(['ignore', 'dismiss', 'raise'].includes(delivery.kind));
  if (delivery.kind === 'dismiss') assert.ok(Number.isSafeInteger(delivery.number) && delivery.number > 0);
  if (delivery.kind === 'raise') {
    assert.equal(typeof delivery.reopened, 'boolean');
    assert.ok(Number.isSafeInteger(delivery.alert.number) && delivery.alert.number > 0);
  }
}

const likely = <T>(good: fc.Arbitrary<T>, other: fc.Arbitrary<unknown>) =>
  fc.oneof({ weight: 5, arbitrary: good }, { weight: 1, arbitrary: other }) as fc.Arbitrary<T>;

const action = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom('created', 'reopened', 'reopened_by_user', 'appeared_in_branch', 'closed_by_user') },
  fc.constantFrom('created', 'reopened', 'reopened_by_user', 'appeared_in_branch', 'closed_by_user', 'dismissed', 'fixed', 'auto_dismissed', 'auto_reopened', 'reintroduced'),
  fc.string(),
);
const number = likely(fc.integer({ min: 1, max: 100 }), fc.oneof(fc.integer({ min: -3, max: 100 }), fc.constant(Number.MAX_SAFE_INTEGER + 2), fc.constant(1.5), fc.string(), fc.jsonValue()));
const state = likely(fc.constant('open'), fc.oneof(fc.constantFrom('dismissed', 'fixed', 'auto_dismissed'), fc.jsonValue()));
const stamp = likely(fc.constant(null), fc.oneof(fc.constant('2026-12-01T00:00:00Z'), fc.jsonValue()));
const ref = likely(fc.constantFrom('refs/heads/main', ''), fc.oneof(fc.constantFrom('refs/heads/dev', 'main'), fc.string(), fc.jsonValue()));
const commit = fc.oneof(fc.integer({ min: 0, max: 99 }).map(sha), fc.stringMatching(/^[0-9a-f]{39,41}$/), fc.string(), fc.jsonValue());

test('codeqlDelivery answers a delivery for any JSON', async () => {
  await fc.assert(fc.property(fc.jsonValue(), (value) => {
    assertDelivery(codeqlDelivery(value));
  }), RUN);
});

test('codeqlDelivery answers a delivery for payloads shaped like GitHub\'s', async () => {
  const kinds = new Set<string>();
  await fc.assert(fc.property(
    fc.record({ action, ref, commit_oid: commit, number, state, dismissed_at: stamp, tool: likely(fc.constant('CodeQL'), fc.string()), branch: likely(fc.constant('main'), fc.jsonValue()), instanceCommit: commit }),
    (v) => {
      // The builder types its overrides for valid input; the generated ones are deliberately wider.
      const base = payload({ action: v.action, ref: v.ref, commit_oid: v.commit_oid as string, number: v.number as number, tool: v.tool, alert: { state: v.state, dismissed_at: v.dismissed_at }, instance: { commit_sha: v.instanceCommit } });
      base.repository.default_branch = v.branch as string;
      const delivery = codeqlDelivery(base);
      kinds.add(delivery.kind);
      assertDelivery(delivery);
    },
  ), RUN);
  assert.deepEqual([...kinds].sort(), ['dismiss', 'ignore', 'raise']);
});

test('dependabotDelivery answers a delivery for any JSON', async () => {
  await fc.assert(fc.property(fc.jsonValue(), (value) => {
    assertDelivery(dependabotDelivery(value));
  }), RUN);
});

test('dependabotDelivery answers a delivery for payloads shaped like GitHub\'s', async () => {
  const kinds = new Set<string>();
  await fc.assert(fc.property(
    fc.record({ action, number, state, dismissed_at: stamp, extra: fc.dictionary(fc.constantFrom('dependency', 'security_advisory', 'security_vulnerability', 'html_url'), fc.jsonValue()) }),
    (v) => {
      const delivery = dependabotDelivery(dependabotPayload({ action: v.action, number: v.number as number, alert: { state: v.state, dismissed_at: v.dismissed_at, ...v.extra } }));
      kinds.add(delivery.kind);
      assertDelivery(delivery);
    },
  ), RUN);
  assert.deepEqual([...kinds].sort(), ['dismiss', 'ignore', 'raise']);
});
