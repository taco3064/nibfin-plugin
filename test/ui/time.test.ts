import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatTime } from '../../src/ui/time.ts';

test('a saved time is shown in UTC to the minute', () => {
  assert.equal(formatTime('2026-12-10T00:00:00.000Z'), '2026-12-10 00:00 UTC');
  assert.equal(formatTime('2026-12-10T23:59:59+09:00'), '2026-12-10 14:59 UTC');
});

test('a missing or unreadable time is unknown', () => {
  for (const value of [undefined, '', 'yesterday']) assert.equal(formatTime(value), 'unknown');
});
