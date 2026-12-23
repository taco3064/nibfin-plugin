import assert from 'node:assert/strict';
import { test } from 'node:test';

import { globalJsonDeclaration } from '../../src/languages/globaljson.ts';

const read = (text: string) => globalJsonDeclaration('global.json', text);
const sdk = (version: unknown, rollForward?: unknown) => JSON.stringify({ sdk: { version, ...(rollForward === undefined ? {} : { rollForward }) } });

test('rollForward values that use the exact version', () => {
  for (const roll of [undefined, 'patch', 'feature', 'minor', 'major', 'disable']) {
    assert.deepEqual(read(sdk('8.0.404', roll)), { language: 'dotnet', path: 'global.json', version: '8.0.404', line: '8.0', top: [8, 0, 404], sdk: true }, String(roll));
  }
});

test('latestPatch declares the feature band, latestFeature the line', () => {
  assert.deepEqual(read(sdk('8.0.404', 'latestPatch')), { language: 'dotnet', path: 'global.json', version: '8.0.4xx', line: '8.0', top: [8, 0, 499], sdk: true });
  assert.deepEqual(read(sdk('8.0.404', 'latestFeature')), { language: 'dotnet', path: 'global.json', version: '8.0', line: '8.0', top: null });
});

test('latestMinor, latestMajor and unknown spellings are skipped', () => {
  for (const roll of ['latestMinor', 'latestMajor', 'LatestPatch', 'patch ', 'x']) assert.equal(read(sdk('8.0.404', roll)), null, roll);
  assert.equal(read(sdk('8.0.404', 5)), null);
});

test('comments are removed, but not inside strings', () => {
  const text = '// top\n{\n  /* block\n  comment */ "$schema": "https://x.test/a//b/*c*/",\n  "sdk": { "version": "8.0.404" // tail\n  }\n}\n// end';
  assert.equal(read(text)?.version, '8.0.404');
  assert.equal(read('{"sdk":{"version":"8.0.404"}} // x')?.version, '8.0.404');
  assert.equal(read('{"a":"q\\"//","sdk":{"version":"8.0.404"}}')?.version, '8.0.404');
});

test('anything undecidable is skipped', () => {
  for (const text of ['', 'null', '[]', '{', '{"sdk":{"version":"8.0.404"}} /* open', '{"a":"open', '{"a":"x\\', '{}', '{"sdk":null}', '{"sdk":[]}', '{"sdk":"8"}', '{"sdk":{}}']) {
    assert.equal(read(text), null, text);
  }
  for (const version of [8, null, '8.0.4xx', '8.0', '8', '8.0.99', '8.0.x', '9.0.100-preview.1', '8.0.404.1']) assert.equal(read(sdk(version)), null, String(version));
});
