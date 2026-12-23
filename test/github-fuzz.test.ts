/*
 * Fuzz tests of the check of a webhook's signature header: a wrong header gives false, and nothing
 * rejects.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import * as fc from 'fast-check';

import { verifySignature } from '../src/github/webhook.ts';

const RUN = { seed: 172, numRuns: 300 } as const;
const signature = (secret: string, body: string) =>
  `sha256=${createHmac('sha256', secret).update(new TextEncoder().encode(body)).digest('hex')}`;

const header = fc.oneof(fc.constant(null), fc.string(), fc.stringMatching(/^sha256=[0-9a-f]{64}$/), fc.stringMatching(/^sha256=[0-9a-fA-F]{60,68}$/));

test('verifySignature answers false for any wrong header and never rejects', async () => {
  await fc.assert(fc.asyncProperty(fc.string(), fc.string(), header, async (secret, body, given) => {
    const expected = given !== null && given === signature(secret, body) && body !== '';
    assert.equal(await verifySignature(secret, body, given), expected);
  }), RUN);
});

test('verifySignature answers true for the right header', async () => {
  await fc.assert(fc.asyncProperty(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), async (secret, body) => {
    assert.equal(await verifySignature(secret, body, signature(secret, body)), true);
  }), RUN);
});
