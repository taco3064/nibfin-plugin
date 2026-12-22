import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareParts, parseBound } from '../../src/languages/versions.ts';

test('numbers are compared one by one, the shorter list padded with zeros', () => {
  assert.equal(compareParts([21, 0, 13], [21, 0, 13, 0, 0]), 0);
  assert.ok(compareParts([21, 0, 13], [21, 0, 13, 0, 3]) < 0);
  assert.ok(compareParts([1, 27, 5], [1, 27]) > 0);
  assert.ok(compareParts([1, 9], [1, 10]) < 0);
});

test('each language reads its own forms', () => {
  assert.deepEqual(parseBound('go', '0'), { parts: [0], pre: false });
  assert.deepEqual(parseBound('go', '1.27'), { parts: [1, 27], pre: false });
  assert.deepEqual(parseBound('go', '1.27.0-0'), { parts: [1, 27, 0], pre: true });
  assert.deepEqual(parseBound('python', '3.16.0a3'), { parts: [3, 16, 0], pre: true });
  assert.deepEqual(parseBound('python', '3.13.2'), { parts: [3, 13, 2], pre: false });
  assert.deepEqual(parseBound('java', '8u512'), { parts: [8, 0, 512], pre: false });
  assert.deepEqual(parseBound('java', '21.0.13.0.3'), { parts: [21, 0, 13, 0, 3], pre: false });
  assert.deepEqual(parseBound('dotnet', '8.0.428'), { parts: [8, 0, 428], pre: false });
  for (const [language, text] of [
    ['go', 'soon'],
    ['go', '1.2.3.4'],
    ['go', '1.27.0-'],
    ['python', '3.16.0x1'],
    ['java', '1.2.3.4.5.6'],
    ['java', '8u'],
    ['node', '24'],
    ['php', '8.3.x'],
    ['python', '1234567.0'],
  ] as const) assert.equal(parseBound(language, text), null, `${language} ${text}`);
});
