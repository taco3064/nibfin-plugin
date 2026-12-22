import assert from 'node:assert/strict';
import { test } from 'node:test';

import { declaration, type Declaration } from '../../src/languages/declarations.ts';
import { endedLines } from '../../src/languages/ended.ts';
import { ownerText, OWNER_TITLE } from '../../src/languages/owner-text.ts';
import type { Group } from '../../src/languages/affected.ts';
import type { LanguageData, Release } from '../../src/releases/source.ts';

const release = (version: string, over: Partial<Release> = {}): Release => ({
  version,
  line: version.split('.')[0] as string,
  date: '2026-12-01',
  security: true,
  fixVersions: [version],
  announcement: `https://nodejs.org/en/blog/release/v${version}`,
  cves: ['CVE-2026-9'],
  severity: 'high',
  notice: 1,
  ...over,
});
const node = (releases: Release[], lines: LanguageData['lines']): LanguageData[] =>
  [{ language: 'node', readAt: '2026-12-22T00:00:00Z', releases, lines, advisories: [] }];
const declared = (path: string, text: string): Declaration => declaration('node', path, text) as Declaration;
const today = '2026-12-22';
const none = new Set<string>();
const lines = [{ line: '18', end: '2025-04-30' }, { line: '24', end: '2028-04-30' }, { line: '16', end: null }];

test('an ended line with a later security release is listed once, with every declaring file and the newest release', () => {
  const data = node([release('24.5.0'), release('24.6.0', { date: '2026-12-10' }), release('18.20.9', { date: '2025-01-01' })], lines);
  const found = endedLines([declared('b/.nvmrc', '18.20.1'), declared('.nvmrc', '18'), declared('.nvmrc', '18'), declared('x', '24.1.0')], data, today, none);
  assert.equal(found.length, 1);
  assert.equal(found[0]?.line, '18');
  assert.equal(found[0]?.end, '2025-04-30');
  assert.equal(found[0]?.release.version, '24.6.0');
  assert.deepEqual(found[0]?.declared, [{ path: '.nvmrc', version: '18' }, { path: 'b/.nvmrc', version: '18.20.1' }]);
});

test('no line is ended without a later security release, an end date, a known line, or when already raised', () => {
  const old = node([release('18.20.9', { date: '2025-01-01' }), release('24.5.0', { security: false })], lines);
  assert.deepEqual(endedLines([declared('a', '18')], old, today, none), []);
  const data = node([release('24.5.0')], lines);
  assert.deepEqual(endedLines([declared('a', '16')], data, today, none), []);
  assert.deepEqual(endedLines([declared('a', '12')], data, today, none), []);
  assert.deepEqual(endedLines([declared('a', '24.1.0')], data, today, none), []);
  assert.deepEqual(endedLines([declared('a', '18')], [], today, none), []);
  assert.deepEqual(endedLines([declared('a', '18')], data, today, new Set(['node:18'])), []);
  assert.deepEqual(endedLines([declared('a', '18')], node([release('24.5.0')], [{ line: '18', end: today }]), today, none), []);
});

test('the owner action text has its sections, paths in code spans, the reminder and no rule ids', () => {
  const group: Group = { language: 'php', version: '8.3.10', line: '8.3', paths: ['.github/workflows/ci.yml'], releases: [release('8.3.15', { line: '8.3' })], upgrade: '8.3.15', omitted: 0 };
  const ended = endedLines([declared('.nvmrc', '18.20.1')], node([release('24.5.0')], lines), today, none);
  const { title, body, comment } = ownerText([group], ended);
  assert.equal(title, OWNER_TITLE);
  assert.ok(body.startsWith('Plus found language versions in this repository that only the Owner can change.'));
  assert.ok(body.includes('## Set in workflow files'));
  assert.ok(body.includes('- `.github/workflows/ci.yml`'));
  assert.ok(body.includes('Upgrade to `8.3.15`, the fixed version of the `8.3` line.'));
  assert.ok(body.includes('### Node.js line `18`, support ended on 2025-04-30'));
  assert.ok(body.includes('- `.nvmrc` (`18.20.1`)'));
  assert.ok(body.includes('Newest security release since then: `24.5.0`: https://nodejs.org/en/blog/release/v24.5.0. CVE: CVE-2026-9. Severity: high.'));
  assert.ok(body.endsWith('the Owner has to update it there.'));
  assert.ok(comment.startsWith('New findings need the Owner:'));
  assert.ok(!/R\d+\.\d+/.test(body));
  assert.ok(!ownerText([], ended).body.includes('## Set in workflow files'));
  assert.ok(!ownerText([group], []).body.includes('## Version lines'));
});

test('the owner action text without link or CVE says so, lists at most ten files, and is cut to fit', () => {
  const bare = release('24.5.0', { announcement: null, cves: [], severity: null });
  const many = Array.from({ length: 12 }, (_, at) => declared(`d${at}/.nvmrc`, '18'));
  const [ended] = endedLines(many, node([bare], lines), today, none);
  const { body } = ownerText([], ended ? [ended] : []);
  assert.ok(body.includes('announcement link not given. CVE: not given. Severity: not given.'));
  assert.ok(body.includes('- and 2 more'));
  const long: Group = {
    language: 'php',
    version: '8.3.1',
    line: '8.3',
    paths: ['p'],
    upgrade: '8.3.99',
    omitted: 0,
    releases: Array.from({ length: 800 }, (_, at) => release(`8.3.${at + 2}`, { line: '8.3', announcement: `https://php.net/${'x'.repeat(100)}` })),
  };
  const cut = ownerText([long], []);
  assert.ok(cut.body.length <= 60000 - 200);
  assert.ok(cut.body.includes('earlier security releases of this line'));
});

test('several ended lines come back by language, then by numeric line, whatever the declaration order', () => {
  const python: LanguageData = {
    language: 'python',
    readAt: '2026-12-22T00:00:00Z',
    releases: [release('3.13.1', { line: '3.13' })],
    lines: [{ line: '3.9', end: '2025-10-31' }, { line: '3.10', end: '2026-10-31' }],
    advisories: [],
  };
  const data = [...node([release('24.5.0')], lines), python];
  const found = endedLines(
    [declaration('python', 'a', '3.10') as Declaration, declaration('python', 'b', '3.9') as Declaration, declared('c', '18')],
    data,
    today,
    none,
  );
  assert.deepEqual(found.map(({ language, line }) => `${language}:${line}`), ['node:18', 'python:3.9', 'python:3.10']);
});

test('of two later security releases on the same date, the higher version is chosen numerically', () => {
  const data = node([release('24.9.0'), release('24.10.0')], lines);
  const found = endedLines([declared('a', '18')], data, today, none);
  assert.equal(found[0]?.release.version, '24.10.0');
});

test('one path declaring two versions of an ended line lists both, sorted by version', () => {
  const path = '.github/workflows/ci.yml';
  const found = endedLines([declared(path, '18.20.1'), declared(path, '18')], node([release('24.5.0')], lines), today, none);
  assert.deepEqual(found[0]?.declared, [{ path, version: '18' }, { path, version: '18.20.1' }]);
});
