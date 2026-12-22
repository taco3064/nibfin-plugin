import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findings } from '../../src/languages/affected.ts';
import { declaration, lineOf, type Declaration } from '../../src/languages/declarations.ts';
import type { LanguageData, Release } from '../../src/releases/source.ts';

const release = (version: string, line: string): Release => ({
  version,
  line,
  date: '2026-12-01',
  security: true,
  fixVersions: [version],
  announcement: null,
  cves: [],
  severity: null,
  notice: 1,
});
const php = (releases: Release[]): LanguageData[] => [{ language: 'php', readAt: '2026-12-22T00:00:00Z', releases, lines: [{ line: '8.3', end: '2027-12-31' }], advisories: [] }];
const declared = (text: string) => declaration('php', '.github/workflows/ci.yml', text) as Declaration;
const none = new Set<string>();

test('a line follows the language\'s line parts', () => {
  assert.equal(lineOf('node', [24, 1]), '24');
  assert.equal(lineOf('node', [0, 12]), '0.12');
  assert.equal(lineOf('php', [8, 3]), '8.3');
  assert.equal(lineOf('dotnet', [10, 0]), '10.0');
});

test('a PHP declaration is affected by a fix on its own major.minor line', () => {
  const data = php([release('8.3.15', '8.3')]);
  const [group] = findings([declared('8.3.10')], data, '2026-12-22', none);
  assert.equal(group?.upgrade, '8.3.15');
  assert.equal(group?.line, '8.3');
  assert.deepEqual(findings([declared('8.3.15')], data, '2026-12-22', none), []);
  assert.deepEqual(findings([declared('8.3')], data, '2026-12-22', none), []);
  assert.deepEqual(findings([declared('8.3.10')], php([release('8.4.2', '8.4')]), '2026-12-22', none), []);
});

test('a .NET declaration, which gives only its line, is never affected', () => {
  const data: LanguageData[] = [{ language: 'dotnet', readAt: '2026-12-22T00:00:00Z', releases: [release('8.0.11', '8.0')], lines: [], advisories: [] }];
  assert.deepEqual(findings([declaration('dotnet', 'p', '8.0.404') as Declaration], data, '2026-12-22', none), []);
});
