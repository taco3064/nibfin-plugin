import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pythonSource } from '../../src/releases/python.ts';
import type { Advisory, Entry } from '../../src/releases/source.ts';

const [{ parse: parseTree }] = pythonSource.steps as unknown as [{ parse(text: string): unknown }];
const entries = pythonSource.entries as Required<NonNullable<typeof pythonSource.entries>>;

const SHA = 'a'.repeat(40);
const tree = (items: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ truncated: false, tree: items, ...extra });
const blob = (path: string, sha = SHA) => ({ path, type: 'blob', sha });
const entry: Entry = { id: 'PSF-2026-1', revision: SHA, url: 'x' };
const file = (extra: Record<string, unknown> = {}) => JSON.stringify({ id: entry.id, aliases: ['CVE-2026-2297', 'GHSA-1', 3], ...extra });

describe('the Python tree', () => {
  it('keeps the advisory blobs only', () => {
    assert.deepEqual(parseTree(tree([
      blob('advisories/python/PSF-2026-1.json'),
      { path: 'advisories/python', type: 'tree', sha: SHA },
      blob('advisories/python/PSF-2026-2.json', 'bad'),
      blob('advisories/other/PSF-2026-3.json'),
      blob('README.md'),
      { path: 5, type: 'blob', sha: SHA },
      'junk',
    ])), [{ id: 'PSF-2026-1', revision: SHA }]);
  });

  const unusable: Array<[string, string]> = [
    ['a truncated tree', tree([blob('advisories/python/PSF-2026-1.json')], { truncated: true })],
    ['not JSON', 'x'],
    ['no tree list', '{}'],
    ['no matching path', tree([blob('README.md')])],
  ];
  for (const [label, text] of unusable) it(`is unusable with ${label}`, () => assert.equal(parseTree(text), null));
});

describe('the Python plan', () => {
  it('requests raw files of changed entries only', () => {
    const previous = { language: 'python' as const, readAt: '', releases: [], lines: [], advisories: [{ id: 'PSF-2026-1', revision: SHA }] as Advisory[] };
    const plan = entries.plan([[{ id: 'PSF-2026-1', revision: SHA }, { id: 'PSF-2026-2', revision: SHA }]], previous);
    assert.deepEqual(plan.map(({ url }) => url), ['https://raw.githubusercontent.com/psf/advisory-database/main/advisories/python/PSF-2026-2.json']);
  });
});

describe('a Python entry', () => {
  it('keeps the CVE ids and builds the link; ranges wait for the CVE record', () => {
    assert.deepEqual(entries.parse(file(), entry), { advisory: {
      id: 'PSF-2026-1',
      revision: SHA,
      ranges: [],
      fixVersions: [],
      cves: ['CVE-2026-2297'],
      severity: null,
      notice: null,
      link: 'https://github.com/psf/advisory-database/blob/main/advisories/python/PSF-2026-1.json',
    } });
  });

  it('has no CVE ids without aliases, and then makes no second request', () => {
    const part = entries.parse(JSON.stringify({ id: entry.id }), entry) as { advisory: Advisory };
    assert.deepEqual(part.advisory.cves, []);
    assert.equal(entries.follow(part), null);
  });

  it('leaves out a withdrawn entry, with no second request', () => {
    const part = entries.parse(file({ withdrawn: '2026-01-01T00:00:00Z' }), entry);
    assert.deepEqual(part, { advisory: null });
    assert.equal(entries.follow(part), null);
  });

  for (const [label, text] of [['another id', JSON.stringify({ id: 'PSF-2026-2' })], ['not JSON', 'x']] as const) {
    it(`is unusable with ${label}`, () => assert.equal(entries.parse(text, entry), null));
  }
});

describe('the CVE record of a Python entry', () => {
  const part = entries.parse(file(), entry);
  const follow = entries.follow(part) as NonNullable<ReturnType<typeof entries.follow>>;
  const record = (cna: unknown) => JSON.stringify({ containers: { cna } });

  it('asks for the first CVE id', () => assert.equal(follow.url, 'https://cveawg.mitre.org/api/cve/CVE-2026-2297'));

  it('reads the CPython ranges, the fix versions and the severity', () => {
    const { advisory } = follow.parse(record({
      affected: [
        { product: 'Other', versions: [{ version: '1.0', lessThan: '1.1', status: 'affected' }] },
        { product: 'cpython', versions: [
          { version: '3.14.0', lessThan: '3.14.4', status: 'affected', versionType: 'python' },
          { version: '3.13.0', lessThan: '3.14.4', status: 'affected' },
          { version: '3.9.0', status: 'affected' },
          { version: '3.10.0', lessThanOrEqual: '3.10.5', status: 'affected' },
          { version: '3.8.0', lessThan: 'soon', status: 'affected' },
          { version: '3.6.0', lessThanOrEqual: 'soon', status: 'affected' },
          { version: '3.7.0', lessThan: '3.7.1', status: 'unaffected' },
          { version: 'unspecified', lessThan: '3.7.1', status: 'affected' },
          'junk',
        ] },
        'junk',
      ],
      metrics: [{ cvssV3_1: { baseSeverity: 'HIGH' } }, { cvssV4_0: { baseSeverity: 'MEDIUM' } }, { cvssV3_0: { baseSeverity: 'bogus' } }, 'junk'],
    }), part) as { advisory: Advisory };
    assert.deepEqual(advisory.ranges, [
      { component: 'cpython', introduced: '3.14.0', fixed: '3.14.4' },
      { component: 'cpython', introduced: '3.13.0', fixed: '3.14.4' },
      { component: 'cpython', introduced: '3.9.0', fixed: null, last: '3.9.0' },
      { component: 'cpython', introduced: '3.10.0', fixed: null, last: '3.10.5' },
      { component: 'cpython', introduced: '3.8.0', fixed: null },
      { component: 'cpython', introduced: '3.6.0', fixed: null },
    ]);
    assert.deepEqual(advisory.fixVersions, ['3.14.4']);
    assert.equal(advisory.severity, 'medium');
  });

  it('falls back to the next metric type, and gives no severity without a valid one', () => {
    const only = (metrics: unknown[]) => (follow.parse(record({ metrics }), part) as { advisory: Advisory }).advisory.severity;
    assert.equal(only([{ cvssV3_0: { baseSeverity: 'Low' } }]), 'low');
    assert.equal(only([{ cvssV3_1: { baseSeverity: 'NONE' } }, { cvssV3_1: {} }]), null);
    assert.equal(only([]), null);
    assert.equal((follow.parse(record({}), part) as { advisory: Advisory }).advisory.ranges.length, 0);
  });

  it('skips a product without a name or versions, and reads no metrics when they are not a list', () => {
    const { advisory } = follow.parse(record({ affected: [{ product: 5 }, { product: 'CPython' }], metrics: 'x' }), part) as { advisory: Advisory };
    assert.deepEqual(advisory.ranges, []);
    assert.equal(advisory.severity, null);
  });

  it('keeps no CVE ids when the aliases are not a list or not CVE ids', () => {
    for (const aliases of ['x', [5, 'GHSA-1']]) {
      const { advisory } = entries.parse(JSON.stringify({ id: entry.id, aliases }), entry) as { advisory: Advisory };
      assert.deepEqual(advisory.cves, []);
    }
  });

  it('keeps the advisory as it is on a 404', () => assert.equal(follow.parse(null, part), part));

  for (const [label, text] of [['not JSON', 'x'], ['no cna container', '{"containers":{}}'], ['no containers', '{}']] as const) {
    it(`is unusable with ${label}`, () => assert.equal(follow.parse(text, part), null));
  }
});
