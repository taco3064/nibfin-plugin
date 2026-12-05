import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';

import { commentText, issueText, MAX_BODY } from '../../src/sentry/body.ts';
import type { Verification } from '../../src/sentry/verify.ts';
import { SHA, sentryIssue } from './fake.ts';

test('a frame without a column is listed by path and line', () => {
  const v: Verification = { verified: true, release: SHA, frames: [{ path: 'dashboard/src/lib/format.ts', line: 7 }] };
  ok(issueText(sentryIssue(), v).includes('\n- `dashboard/src/lib/format.ts:7`\n'));
});

test('a backtick in a failed check cannot close its code span', () => {
  const text = commentText(sentryIssue(), { verified: false, failed: 'check `x`' });
  ok(text.includes('Verification: unverified — `check \'x\'`'));
});

test('caps a body that long frame paths would push over the limit', () => {
  const path = `dashboard/src/${'a'.repeat(MAX_BODY)}.ts`;
  const v: Verification = { verified: true, release: SHA, frames: [{ path, line: 1 }] };
  for (const text of [issueText(sentryIssue(), v), commentText(sentryIssue(), v)]) {
    ok(text.length <= MAX_BODY);
    ok(text.endsWith('\n\n… (truncated)'));
    equal(text.includes('### Untrusted event text'), false);
  }
});
