import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findings, type Group } from '../../src/languages/affected.ts';
import { declaration, MAX_FILES, versionFiles, type Declaration } from '../../src/languages/declarations.ts';
import { requestText } from '../../src/languages/text.ts';
import type { LanguageData, Release } from '../../src/releases/source.ts';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const blob = (path: string, n = 1, size = 5) => ({ path, type: 'blob', sha: sha(n), size });

test('version files are found in any directory, except where they are not the repository\'s own', () => {
  const { files, capped } = versionFiles([
    blob('.nvmrc', 1),
    blob('web/.node-version', 2),
    blob('node_modules/x/.nvmrc', 3),
    blob('a/node_modules/.nvmrc', 4),
    blob('.github/workflows/.nvmrc', 5),
    blob('big/.nvmrc', 6, 5000),
    blob(`${'d/'.repeat(160)}.nvmrc`, 7),
    blob('.nvmrc.bak', 8),
    { path: 'dir/.nvmrc', type: 'tree', sha: sha(9), size: 1 },
    { path: 'x/.nvmrc', type: 'blob', sha: 'not-a-sha', size: 1 },
    { path: 'y/.nvmrc', type: 'blob', sha: sha(10) },
    null,
    { type: 'blob' },
  ]);
  assert.deepEqual(files.map(({ path }) => path), ['.nvmrc', 'web/.node-version']);
  assert.equal(capped, false);
});

test('at most 30 files are kept, in path order', () => {
  const tree = Array.from({ length: 40 }, (_, at) => blob(`d${String(39 - at).padStart(2, '0')}/.nvmrc`, at + 1));
  const { files, capped } = versionFiles(tree);
  assert.equal(files.length, MAX_FILES);
  assert.equal(files[0]?.path, 'd00/.nvmrc');
  assert.equal(capped, true);
});

const read = (text: string) => declaration('node', '.nvmrc', text);

test('declarations are read from the first line that holds a version', () => {
  assert.deepEqual(read('v24.1.3\n'), { language: 'node', path: '.nvmrc', version: '24.1.3', line: '24', top: [24, 1, 3] });
  assert.deepEqual(read('# comment\r\n\n 20.5 # now\nlts/*'), { language: 'node', path: '.nvmrc', version: '20.5', line: '20', top: [20, 5, Number.MAX_SAFE_INTEGER] });
  assert.deepEqual(read('22.4.x')?.top, [22, 4, Number.MAX_SAFE_INTEGER]);
  assert.equal(read('22.4.x')?.version, '22.4');
  assert.deepEqual(read('0.12.7'), { language: 'node', path: '.nvmrc', version: '0.12.7', line: '0.12', top: [0, 12, 7] });
  for (const whole of ['24', 'v24', '24.x', '24.X.x', '24.x.x']) {
    assert.deepEqual(read(whole), { language: 'node', path: '.nvmrc', version: '24', line: '24', top: null });
  }
});

test('what cannot be decided is skipped', () => {
  for (const text of ['', '# only a comment', 'lts/*', 'node', '>=20', '20.1.2.3', '20.x.5', '0', '0.x', 'v', '20..1', '1234567.1', 'a.b', '20.1.x.2']) {
    assert.equal(read(text), null, text);
  }
});

const release = (version: string, over: Partial<Release> = {}): Release => ({
  version,
  line: version.startsWith('0.') ? version.split('.').slice(0, 2).join('.') : (version.split('.')[0] as string),
  date: '2026-12-01',
  security: true,
  fixVersions: [version],
  announcement: `https://nodejs.org/en/blog/release/v${version}`,
  cves: [],
  severity: null,
  notice: 1,
  ...over,
});

const data = (releases: Release[], lines: LanguageData['lines'] = []): LanguageData[] =>
  [{ language: 'node', readAt: '2026-12-22T00:00:00Z', releases, lines, advisories: [] }];
const declared = (path: string, text: string): Declaration => declaration('node', path, text) as Declaration;
const today = '2026-12-22';

test('a declaration is affected when what it allows is below the fix of its line', () => {
  const releases = data([release('24.5.0'), release('24.2.0', { date: '2026-11-01' })]);
  const none = new Set<string>();
  assert.deepEqual(findings([declared('a', '24.1')], releases, today, none)[0]?.releases.map(({ version }) => version), ['24.5.0', '24.2.0']);
  assert.equal(findings([declared('a', '24.1')], releases, today, none)[0]?.upgrade, '24.5.0');
  assert.equal(findings([declared('a', '24.3.0')], releases, today, none)[0]?.upgrade, '24.5.0');
  assert.equal(findings([declared('a', '24.3.0')], releases, today, none)[0]?.releases.length, 1);
  assert.deepEqual(findings([declared('a', '24.5.0')], releases, today, none), []);
  assert.deepEqual(findings([declared('a', '24.6.0')], releases, today, none), []);
  assert.deepEqual(findings([declared('a', '24')], releases, today, none), []);
  assert.deepEqual(findings([declared('a', '24.5')], releases, today, none), []);
  assert.equal(findings([declared('a', '24.4')], releases, today, none).length, 1);
});

test('other lines, releases that are not security releases, and raised releases are left out', () => {
  const releases = data([
    release('22.9.0'),
    release('24.5.0', { security: false, fixVersions: [] }),
    release('24.4.0', { fixVersions: ['22.1.0', 'bad'] }),
    release('24.3.0'),
  ]);
  const found = findings([declared('a', '24.1.0')], releases, today, new Set(['node:24.3.0']));
  assert.deepEqual(found, []);
  assert.equal(findings([declared('a', '24.1.0')], releases, today, new Set())[0]?.releases.length, 1);
  assert.deepEqual(findings([declared('a', '18.1.0')], releases, today, new Set()), []);
  assert.deepEqual(findings([declared('a', '24.1.0')], [], today, new Set()), []);
});

test('an ended line is left out, a line with no end or missing from the data counts as supported', () => {
  const releases = data([release('20.3.0'), release('22.9.0'), release('18.9.0')], [
    { line: '20', end: '2026-04-30' },
    { line: '22', end: '2027-04-30' },
    { line: '18', end: null },
  ]);
  const found = findings([declared('a', '20.1.0'), declared('b', '22.1.0'), declared('c', '18.1.0')], releases, today, new Set());
  assert.deepEqual(found.map(({ line }) => line), ['18', '22']);
  assert.equal(findings([declared('a', '22.1.0')], data([release('22.9.0')]), today, new Set()).length, 1);
});

test('declarations of one version are grouped with their paths, in a fixed order', () => {
  const releases = data([release('24.5.0'), release('22.9.0')]);
  const found = findings([declared('z/.nvmrc', '24.1'), declared('a/.nvmrc', '24.1'), declared('z/.nvmrc', '24.1'), declared('b', '22.1')], releases, today, new Set());
  assert.deepEqual(found.map(({ version, paths }) => [version, paths]), [['22.1', ['b']], ['24.1', ['a/.nvmrc', 'z/.nvmrc']]]);
});

test('a line of major version 0, and a release with several fix versions', () => {
  const old = release('0.12.18', { line: '0.12' });
  const found = findings([declared('a', '0.12.1')], data([old]), today, new Set());
  assert.equal(found[0]?.line, '0.12');
  assert.equal(found[0]?.upgrade, '0.12.18');
  const several = data([release('24.7.0', { fixVersions: ['24.7.0', '24.5.0', '22.1.0'] })]);
  assert.equal(findings([declared('a', '24.1.0')], several, today, new Set())[0]?.upgrade, '24.7.0');
});

test('a text that cannot be made shorter is given as it is', () => {
  const [group] = findings([declared('a', '24.1')], data([release('24.5.0')]), today, new Set());
  const paths = Array.from({ length: 400 }, (_, at) => `${String(at).padStart(3, '0')}/${'d'.repeat(290)}`);
  const { body } = requestText([{ ...(group as Group), paths }]);
  assert.ok(body.length > 60000);
});

test('the text lists each finding with its fields, never a rule id, and cuts the oldest releases for length', () => {
  const releases = data([release('24.5.0', { cves: ['CVE-2026-1', 'CVE-2026-2'], severity: 'high' }), release('24.2.0', { announcement: null })]);
  const found = findings([declared('we`ird/.nvmrc', '24.1')], releases, today, new Set());
  const { title, body, comment } = requestText(found);
  assert.equal(title, 'Language security updates');
  assert.match(body, /^Official security releases fix versions of language runtimes this repository declares\./);
  assert.ok(body.includes('### Node.js `24.1`'));
  assert.ok(body.includes('- ``we`ird/.nvmrc``'));
  assert.ok(body.includes('Upgrade to `24.5.0`, the fixed version of the `24` line.'));
  assert.ok(body.includes('- Fixed in `24.5.0`: https://nodejs.org/en/blog/release/v24.5.0. CVE: CVE-2026-1, CVE-2026-2. Severity: high.'));
  assert.ok(body.includes('- Fixed in `24.2.0`: announcement link not given. CVE: not given. Severity: not given.'));
  assert.ok(body.includes('the Owner has to update it there.'));
  assert.ok(comment.startsWith('New security releases affect this repository:'));
  assert.ok(!/\bR\d+\.\d+/.test(body + comment));

  const many = data(Array.from({ length: 800 }, (_, at) => release(`24.${at + 5}.0`, { date: `2026-12-${String(1 + (at % 20)).padStart(2, '0')}` })));
  const long = requestText(findings([declared('a', '24.1')], many, today, new Set()));
  assert.ok(long.body.length <= 60000 - 200 && long.comment.length <= 60000 - 200);
  assert.match(long.body, /and \d+ earlier security releases of this line, also fixed by the version above\./);
  assert.ok(long.body.includes('Upgrade to `24.804.0`'));
});

test('the version files of every language are found in any directory, and excluded where they are not the repository\'s own', () => {
  const names = ['.python-version', 'global.json', '.php-version', '.java-version', '.go-version'];
  const tree = names.flatMap((name, at) => [blob(name, at + 1), blob(`a/b/${name}`, at + 20), blob(`node_modules/${name}`, at + 40), blob(`.github/workflows/${name}`, at + 60)]);
  const { files } = versionFiles(tree);
  assert.deepEqual(files.map(({ path, language }) => [path, language]), [
    ['.go-version', 'go'],
    ['.java-version', 'java'],
    ['.php-version', 'php'],
    ['.python-version', 'python'],
    ['a/b/.go-version', 'go'],
    ['a/b/.java-version', 'java'],
    ['a/b/.php-version', 'php'],
    ['a/b/.python-version', 'python'],
    ['a/b/global.json', 'dotnet'],
    ['global.json', 'dotnet'],
  ]);
});

test('the plain version files of the other languages are read from their first line', () => {
  const top = (language: 'python' | 'php' | 'java' | 'go', text: string) => declaration(language, 'f', text)?.top;
  assert.deepEqual(top('python', '3.12.4\n'), [3, 12, 4]);
  assert.equal(top('python', '3.12'), null);
  assert.equal(declaration('python', 'f', '3.12')?.line, '3.12');
  assert.equal(declaration('php', 'f', '8.2')?.line, '8.2');
  assert.equal(declaration('php', 'f', '8'), null);
  assert.deepEqual(top('java', '21.0.2'), [21, 0, 2]);
  assert.equal(declaration('java', 'f', '21')?.top, null);
  assert.equal(declaration('java', 'f', 'openjdk64-21.0.2'), null);
  assert.deepEqual(top('go', '1.22.3'), [1, 22, 3]);
});
