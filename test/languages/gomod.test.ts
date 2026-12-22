import assert from 'node:assert/strict';
import { test } from 'node:test';

import { goModDeclarations } from '../../src/languages/gomod.ts';

const read = (text: string) => goModDeclarations('go.mod', text);

test('the go and toolchain lines give exact versions', () => {
  assert.deepEqual(read('module x\n\ngo 1.22\n'), [{ language: 'go', path: 'go.mod', version: '1.22', line: '1.22', top: [1, 22, 0] }]);
  assert.deepEqual(read('go 1.22.3 // comment\r\ntoolchain go1.22.4-custom\n'), [
    { language: 'go', path: 'go.mod', version: '1.22.3', line: '1.22', top: [1, 22, 3] },
    { language: 'go', path: 'go.mod', version: '1.22.4', line: '1.22', top: [1, 22, 4] },
  ]);
  assert.equal(read('go "1.21.0"')[0]?.version, '1.21.0');
  assert.equal(read('toolchain go1.23.1')[0]?.version, '1.23.1');
});

test('what cannot be decided is skipped', () => {
  assert.deepEqual(read('toolchain default'), []);
  assert.deepEqual(read('go 1.23rc1\ntoolchain go1.24rc2'), []);
  assert.deepEqual(read('go 1\ngo1.22\ntoolchain 1.22.1'), []);
  assert.deepEqual(read('require (\n\tgo 1.22\n)\n'), []);
  assert.deepEqual(read(''), []);
});
