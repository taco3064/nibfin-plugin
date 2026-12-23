/*
 * Fuzz tests of the reader of a language's version text: any text gives a bound or null, never an
 * exception.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as fc from 'fast-check';

import { parseBound } from '../../src/languages/versions.ts';
import type { Language } from '../../src/releases/source.ts';

const RUN = { seed: 172, numRuns: 500 } as const;
const LANGUAGES: Language[] = ['node', 'dotnet', 'php', 'java', 'go', 'python'];
const language = fc.constantFrom(...LANGUAGES);

const versionLike = fc.oneof(
  fc.stringMatching(/^v?[0-9]{1,8}(\.[0-9]{1,8}){0,5}(u[0-9]{1,3}|-[A-Za-z0-9.+-]{0,8}|(a|b|rc)[0-9]{0,2})?$/),
  fc.stringMatching(/^[0-9]{1,8}(\.[0-9]{1,8}){0,2}(\.x|\.\*)?$/),
  fc.stringMatching(/^1\.[0-9]\.0_[0-9]{1,3}$/),
  fc.string({ maxLength: 20 }),
);

function assertBound(found: ReturnType<typeof parseBound>) {
  if (found === null) return;
  assert.ok(found.parts.length > 0);
  assert.ok(found.parts.every((part) => Number.isSafeInteger(part) && part >= 0));
  assert.equal(typeof found.pre, 'boolean');
}

test('parseBound answers a bound or null for any text', async () => {
  await fc.assert(fc.property(language, fc.string(), (lang, text) => {
    assertBound(parseBound(lang, text));
  }), RUN);
});

test('parseBound answers a bound or null for texts shaped like versions', async () => {
  let accepted = 0;
  await fc.assert(fc.property(language, versionLike, (lang, text) => {
    const found = parseBound(lang, text);
    assertBound(found);
    if (found) accepted += 1;
  }), RUN);
  assert.ok(accepted > 0);
});
