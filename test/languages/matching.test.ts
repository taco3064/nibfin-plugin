import assert from 'node:assert/strict';
import { test } from 'node:test';

import { advisoryGroups, unfixedLines } from '../../src/languages/advisories.ts';
import { findings } from '../../src/languages/affected.ts';
import { declaration, type Declaration } from '../../src/languages/declarations.ts';
import { goModDeclarations } from '../../src/languages/gomod.ts';
import type { Advisory, AdvisoryRange, Language, LanguageData, Release } from '../../src/releases/source.ts';

const TODAY = '2026-12-22';
const none = new Set<string>();

const release = (version: string, line: string, over: Partial<Release> = {}): Release => ({
  version,
  line,
  date: '2026-12-01',
  security: true,
  fixVersions: [version],
  announcement: `https://example.com/${version}`,
  cves: [],
  severity: null,
  notice: 1,
  ...over,
});
const data = (language: Language, releases: Release[], advisories: Advisory[] = []): LanguageData[] => [{ language, readAt: '2026-12-22T00:00:00Z', releases, lines: [], advisories }];
const advisory = (id: string, ranges: AdvisoryRange[], over: Partial<Advisory> = {}): Advisory => ({
  id,
  revision: 'x',
  ranges,
  fixVersions: [],
  link: `https://pkg.go.dev/vuln/${id}`,
  cves: ['CVE-2026-1'],
  severity: 'high',
  notice: 1,
  ...over,
});
const range = (introduced: string, fixed: string | null, over: Partial<AdvisoryRange> = {}): AdvisoryRange => ({ component: 'stdlib', introduced, fixed, ...over });
const go = (version: string) => declaration('go', 'Dockerfile', version) as Declaration;
const python = (version: string) => declaration('python', 'Dockerfile', version) as Declaration;
const groups = (declarations: Declaration[], advisories: Advisory[], language: Language = 'go', raised = none) =>
  advisoryGroups(declarations, data(language, [], advisories), TODAY, raised);
const unfixed = (declarations: Declaration[], advisories: Advisory[], language: Language = 'go', raised = none) =>
  unfixedLines(declarations, data(language, [], advisories), TODAY, raised);

test('Java: a declared update at or below the newest affected update of its line is affected', () => {
  const advisoryRelease = release('2026-11-17:21', '21', { fixVersions: [], fixedAfter: '21.0.13.0.3' });
  const java = (text: string) => declaration('java', 'Dockerfile', text) as Declaration;
  const run = (text: string) => findings([java(text)], data('java', [advisoryRelease]), TODAY, none);
  for (const text of ['21.0.13', '21.0.13.0.3', '21.0.3']) {
    const [group] = run(text);
    assert.equal(group?.upgrade, '21.0.13.0.3', text);
    assert.equal(group?.after, true);
    assert.equal(group?.releases[0]?.after, '21.0.13.0.3');
  }
  for (const text of ['21.0.13.1', '21', '21.0', '21.0.14']) assert.deepEqual(run(text), [], text);
  const eight = release('2026-11-17:8', '8', { fixVersions: [], fixedAfter: '8u512' });
  assert.equal(findings([java('8u504')], data('java', [eight]), TODAY, none)[0]?.upgrade, '8u512');
  assert.deepEqual(findings([java('8u514')], data('java', [eight]), TODAY, none), []);
  assert.deepEqual(findings([java('8u504')], data('java', [{ ...eight, fixedAfter: 'soon' }]), TODAY, none), []);
  assert.deepEqual(findings([java('21.0.3')], data('java', [advisoryRelease]), TODAY, new Set(['java:2026-11-17:21'])), []);
});

test('.NET: a runtime is compared with the release, an SDK with the SDKs of the release', () => {
  const dotnet = (text: string, kind: 'sdk' | 'runtime') => declaration('dotnet', 'p', text, kind) as Declaration;
  const releases = [release('8.0.34', '8.0', { sdks: ['8.0.134', '8.0.428'] })];
  const run = (text: string, kind: 'sdk' | 'runtime', list = releases) => findings([dotnet(text, kind)], data('dotnet', list), TODAY, none);
  assert.equal(run('8.0.8', 'runtime')[0]?.upgrade, '8.0.34');
  assert.deepEqual(run('8.0.34', 'runtime'), []);
  const [sdk] = run('8.0.130', 'sdk');
  assert.equal(sdk?.upgrade, '8.0.134');
  assert.equal(sdk?.sdk, true);
  assert.equal(sdk?.releases[0]?.fix, '8.0.134');
  assert.equal(run('8.0.312', 'sdk')[0]?.upgrade, '8.0.428');
  assert.deepEqual(run('8.0.4xx', 'sdk'), []);
  assert.equal(run('8.0.3xx', 'sdk')[0]?.upgrade, '8.0.428');
  assert.deepEqual(run('8.0.428', 'sdk'), []);
  assert.deepEqual(run('8.0.500', 'sdk'), []);
  assert.deepEqual(run('8.0.130', 'sdk', [release('8.0.34', '8.0')]), []);
  assert.deepEqual(run('8.0.130', 'sdk', [release('8.0.34', '8.0', { sdks: [] })]), []);
  assert.deepEqual(run('8.0.130', 'sdk', [release('8.0.34', '8.0', { sdks: ['8.0.134', 'bad', '9.0.100'] }), release('8.0.33', '8.0', { sdks: ['8.0.100'] })]).map(({ upgrade }) => upgrade), ['8.0.134']);
  assert.deepEqual(run('8.0.200', 'sdk', [release('8.0.34', '8.0', { sdks: ['8.0.134'] })]), []);
  assert.deepEqual(run('8.0', 'sdk'), []);
  assert.equal(findings([dotnet('8.0.130', 'sdk'), dotnet('8.0.130', 'sdk')], data('dotnet', releases), TODAY, none)[0]?.paths.length, 1);
});

test('Go: the upgrade is the lowest version of the line outside every range, from any advisory', () => {
  const a = advisory('GO-2026-1', [range('1.27.0-0', '1.27.5')]);
  const b = advisory('GO-2026-2', [range('1.27.4', '1.27.6')], { link: 'https://pkg.go.dev/vuln/GO-2026-2' });
  const [group] = groups([go('1.27.2')], [a]);
  assert.equal(group?.upgrade, '1.27.5');
  assert.deepEqual(group?.releases.map(({ version, fix, advisory: flag }) => [version, fix, flag]), [['GO-2026-1', '1.27.5', true]]);
  const [regression] = groups([go('1.27.2')], [a, b]);
  assert.equal(regression?.upgrade, '1.27.6');
  assert.deepEqual(regression?.releases.map(({ version }) => version), ['GO-2026-1']);
  // A candidate from an advisory that does not affect the declaration is the upgrade.
  const other = advisory('GO-2026-3', [range('1.27.4', '1.27.6', { component: 'toolchain' })]);
  assert.equal(groups([go('1.27.2')], [a, other])[0]?.upgrade, '1.27.6');
  assert.deepEqual(groups([go('1.27.2')], [a], 'go', new Set(['go:GO-2026-1'])), []);
  const raisedOne = groups([go('1.27.2')], [a, advisory('GO-2026-9', [range('1.27.0', '1.27.7')])], 'go', new Set(['go:GO-2026-1']));
  assert.equal(raisedOne[0]?.upgrade, '1.27.7');
  assert.deepEqual(raisedOne[0]?.releases.map(({ version }) => version), ['GO-2026-9']);
  assert.deepEqual(groups([go('1.27.5')], [a]), []);
  assert.deepEqual(groups([go('1.27')], [a]), []);
  assert.deepEqual(groups([go('1.27.2')], [advisory('GO-2026-4', [range('1.27.0', '1.27.5', { component: 'other' })])]), []);
  assert.deepEqual(groups([go('1.27.2')], [advisory('GO-2026-5', [])]), []);
});

test('Go: a line without a fix goes to the no-fix lines, once per line', () => {
  const old = advisory('GO-2026-1', [range('0', '1.26.12')]);
  assert.deepEqual(groups([go('1.25.3')], [old]), []);
  const found = unfixed([go('1.25.3'), { ...go('1.25.4'), path: 'go.mod' }, go('1.25.3')], [old]);
  assert.equal(found.length, 1);
  assert.equal(found[0]?.line, '1.25');
  assert.equal(found[0]?.fix, '1.26.12');
  assert.deepEqual(found[0]?.declared, [{ path: 'Dockerfile', version: '1.25.3' }, { path: 'go.mod', version: '1.25.4' }]);
  assert.deepEqual(found[0]?.advisories.map(({ version, fix }) => [version, fix]), [['GO-2026-1', '1.26.12']]);
  assert.deepEqual(unfixed([go('1.25.3')], [old], 'go', new Set(['go:1.25'])), []);
  // Another advisory on the same line, and a second declaration with another fix.
  const more = advisory('GO-2026-2', [range('1.25.0', '1.26.20')]);
  const both = unfixed([go('1.25.3'), go('1.25.4')], [old, more]);
  assert.equal(both[0]?.fix, '1.26.20');
  assert.deepEqual(both[0]?.advisories.map(({ version, fix }) => [version, fix]), [['GO-2026-2', '1.26.20'], ['GO-2026-1', '1.26.12']]);
  // The next fix is on a later line because the range of another advisory covers the rest of the line.
  const covered = [advisory('GO-2026-1', [range('1.27.0-0', '1.27.5')]), advisory('GO-2026-2', [range('1.27.5', '1.27.9')]), advisory('GO-2026-3', [range('1.27.0', '1.28.2')])];
  assert.deepEqual(groups([go('1.27.2')], covered), []);
  assert.equal(unfixed([go('1.27.2')], covered)[0]?.fix, '1.28.2');
  // One declaration with a fix on its line, one without, of the same line.
  const mixed = [advisory('GO-2026-1', [range('1.27.0', '1.27.5')]), advisory('GO-2026-2', [range('1.27.6', '1.28.1')])];
  assert.equal(groups([go('1.27.2'), go('1.27.7')], mixed).length, 1);
  assert.equal(unfixed([go('1.27.2'), go('1.27.7')], mixed).length, 1);
  assert.equal(unfixed([go('1.27.2'), go('1.27.7')], mixed)[0]?.declared[0]?.version, '1.27.7');
});

test('several lines and versions are listed in a fixed order', () => {
  const old = advisory('GO-2026-1', [range('0', '1.26.12')]);
  assert.deepEqual(unfixed([go('1.24.1'), go('1.25.3')], [old]).map(({ line }) => line), ['1.24', '1.25']);
  const fixed = advisory('GO-2026-2', [range('1.26.0', '1.26.20')]);
  assert.deepEqual(groups([go('1.26.5'), go('1.26.1')], [fixed]).map(({ version }) => version), ['1.26.1', '1.26.5']);
});

test('Go: a range with no fixed version covers every later version', () => {
  const a = advisory('GO-2026-1', [range('1.27.0-0', '1.27.5')]);
  const open = advisory('GO-2026-2', [range('1.27.3', null)]);
  assert.deepEqual(groups([go('1.27.2')], [a, open]), []);
  assert.equal(unfixed([go('1.27.2')], [a, open]).length, 0);
  const everything = advisory('GO-2026-3', [range('0', null)]);
  assert.deepEqual(groups([go('1.27.2')], [a, everything]), []);
  assert.deepEqual(unfixed([go('1.27.2')], [a, everything]), []);
  assert.deepEqual(groups([go('1.27.2')], [open]), []);
  // An open range that starts later leaves the lower fix usable.
  assert.equal(groups([go('1.27.2')], [a, advisory('GO-2026-4', [range('1.28.0', null)])])[0]?.upgrade, '1.27.5');
});

test('Go: go.mod versions and the toolchain range count', () => {
  const [exact] = goModDeclarations('go.mod', 'module x\ngo 1.22\n');
  const a = advisory('GO-2026-1', [range('0', '1.22.5', { component: 'toolchain' })]);
  assert.equal(groups([exact as Declaration], [a])[0]?.upgrade, '1.22.5');
  assert.equal(groups([exact as Declaration], [advisory('GO-2026-2', [range('1.22.0', '1.22.2')])])[0]?.upgrade, '1.22.2');
  // A pre-release fix is no candidate, and a pre-release `introduced` is read through its release part.
  assert.deepEqual(groups([exact as Declaration], [advisory('GO-2026-3', [range('0', '1.22.0-rc.1')])]), []);
});

test('Python: ranges of cpython, inclusive ends and single versions', () => {
  const cpython = (introduced: string, fixed: string | null, over: Partial<AdvisoryRange> = {}) => range(introduced, fixed, { component: 'cpython', ...over });
  const run = (text: string, advisories: Advisory[]) => groups([python(text)], advisories, 'python');
  const a = advisory('PSF-2026-1', [cpython('3.12.0', '3.12.6')]);
  assert.equal(run('3.12.4', [a])[0]?.upgrade, '3.12.6');
  const single = advisory('PSF-2026-2', [cpython('3.12.0', null, { last: '3.12.0' })]);
  assert.equal(run('3.12.4', [a, single])[0]?.upgrade, '3.12.6');
  assert.deepEqual(run('3.12.0', [single]), []);
  assert.deepEqual(run('3.12.0', [a, single]).map(({ upgrade, releases }) => [upgrade, releases.map(({ version }) => version)]), [['3.12.6', ['PSF-2026-1']]]);
  const inclusive = advisory('PSF-2026-3', [cpython('3.12.0', null, { last: '3.12.6' })]);
  assert.deepEqual(run('3.12.4', [a, inclusive]), []);
  const next = advisory('PSF-2026-4', [cpython('3.12.0', '3.12.7')]);
  assert.equal(run('3.12.4', [a, inclusive, next])[0]?.upgrade, '3.12.7');
  const prerelease = advisory('PSF-2026-5', [cpython('0', '3.15.0a6')]);
  assert.deepEqual(groups([python('3.15.0')], [prerelease], 'python'), []);
  assert.deepEqual(run('3.12.4', [advisory('PSF-2026-6', [cpython('0', '3.15.0a6')])]), []);
  const preLast = advisory('PSF-2026-7', [cpython('3.12.0', null, { last: '3.13.0a2' })]);
  assert.deepEqual(run('3.12.4', [a, preLast]), []);
  assert.deepEqual(run('3.12.4', [a, advisory('PSF-2026-8', [cpython('3.12.0', null, { last: '3.12.9' })]), next]), []);
  assert.equal(run('3.12.4', [a, advisory('PSF-2026-8', [cpython('3.12.0', null, { last: '3.12.5' })])])[0]?.upgrade, '3.12.6');
  // A range with neither end is open-ended.
  assert.deepEqual(run('3.12.4', [a, advisory('PSF-2026-9', [cpython('3.12.6', null)])]), []);
  assert.deepEqual(run('3.14', [a]), []);
});

test('an unreadable range stops the comparison of its language, and a missing advisory list is empty', () => {
  const bad = advisory('GO-2026-1', [range('soon', '1.27.5')]);
  assert.deepEqual(groups([go('1.27.2')], [bad, advisory('GO-2026-2', [range('1.27.0', '1.27.5')])]), []);
  for (const over of [range('1.27.0', 'soon'), range('1.27.0', null, { last: 'soon' })]) assert.deepEqual(groups([go('1.27.2')], [advisory('GO-2026-3', [over])]), []);
  const stored = data('go', []);
  delete (stored[0] as Partial<LanguageData>).advisories;
  assert.deepEqual(advisoryGroups([go('1.27.2')], stored, TODAY, none), []);
  assert.deepEqual(advisoryGroups([go('1.27.2')], [], TODAY, none), []);
  const ended: LanguageData[] = [{ ...data('go', [], [advisory('GO-2026-1', [range('1.27.0', '1.27.5')])])[0] as LanguageData, lines: [{ line: '1.27', end: '2026-01-01' }] }];
  assert.deepEqual(advisoryGroups([go('1.27.2')], ended, TODAY, none), []);
  assert.deepEqual(advisoryGroups([declaration('node', 'p', '24.1.0') as Declaration], data('node', []), TODAY, none), []);
});

test('two files that declare the same version share one group with sorted paths, once each', () => {
  const a = advisory('GO-2026-1', [range('1.27.0', '1.27.5')]);
  const at = (path: string, version: string) => declaration('go', path, version) as Declaration;
  const result = groups([at('z/Dockerfile', '1.27.2'), at('go.mod', '1.27.2'), at('z/Dockerfile', '1.27.2')], [a]);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0]?.paths, ['go.mod', 'z/Dockerfile']);
});
