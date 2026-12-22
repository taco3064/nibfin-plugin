import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { goSource } from '../../src/releases/go.ts';
import type { Entry, Advisory } from '../../src/releases/source.ts';

const [{ parse: parseIndex }] = goSource.steps as unknown as [{ parse(text: string): unknown }];
const entries = goSource.entries as NonNullable<typeof goSource.entries>;

const TIME = '2026-06-25T22:34:34Z';
const index = (...modules: Array<[string, Array<Record<string, unknown>>]>) =>
  JSON.stringify(modules.map(([path, vulns]) => ({ path, vulns })));
const entry: Entry = { id: 'GO-2026-0001', revision: TIME, url: 'https://vuln.go.dev/ID/GO-2026-0001.json' };

const osv = (affected: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id: 'GO-2026-0001', aliases: ['CVE-2026-1111', 'GHSA-xxxx', 7], affected, ...extra });
const std = (events: unknown[], name = 'stdlib') => ({ package: { name }, ranges: [{ type: 'SEMVER', events }] });

describe('the Go index', () => {
  it('keeps stdlib and toolchain ids once with the latest modified time', () => {
    const parsed = parseIndex(index(
      ['stdlib', [{ id: 'GO-2026-0001', modified: '2026-01-01T00:00:00Z', fixed: '1.2.3' }, { id: 'GO-2026-0001', modified: TIME }]],
      ['toolchain', [{ id: 'GO-2026-0002', modified: TIME }, { id: 'GO-2026-0001', modified: '2025-01-01T00:00:00Z' }]],
      ['golang.org/x/net', [{ id: 'GO-2026-0003', modified: TIME }]],
    ));
    assert.deepEqual(parsed, [{ id: 'GO-2026-0001', revision: TIME }, { id: 'GO-2026-0002', revision: TIME }]);
  });

  const unusable: Array<[string, string]> = [
    ['not JSON', 'x'],
    ['not an array', '{}'],
    ['neither module', index(['golang.org/x/net', []])],
    ['no vulns list', JSON.stringify([{ path: 'stdlib' }])],
    ['a bad id', index(['stdlib', [{ id: 'GO-1', modified: TIME }]])],
    ['a non-object row', index(['stdlib', ['x'] as never])],
    ['a bad time', index(['stdlib', [{ id: 'GO-2026-0001', modified: 'yesterday' }]])],
  ];
  for (const [label, text] of unusable) it(`is unusable with ${label}`, () => assert.equal(parseIndex(text), null));
});

describe('the Go plan', () => {
  it('requests only new or modified entries, with URLs built from the id', () => {
    const previous = { language: 'go' as const, readAt: '', releases: [], lines: [], advisories: [
      { id: 'GO-2026-0001', revision: TIME },
      { id: 'GO-2026-0002', revision: 'old' },
    ] as Advisory[] };
    const plan = entries.plan([[
      { id: 'GO-2026-0001', revision: TIME },
      { id: 'GO-2026-0002', revision: TIME },
      { id: 'GO-2026-0003', revision: TIME },
    ]], previous as never);
    assert.deepEqual(plan.map(({ id, url }) => [id, url]), [
      ['GO-2026-0002', 'https://vuln.go.dev/ID/GO-2026-0002.json'],
      ['GO-2026-0003', 'https://vuln.go.dev/ID/GO-2026-0003.json'],
    ]);
  });
});

describe('a Go entry', () => {
  it('reads the stdlib and toolchain ranges, pairing each introduced with the next fixed', () => {
    const part = entries.parse(osv([
      std([{ introduced: '1.26.0-0' }, { fixed: '1.26.4' }, { introduced: '1.27.0-0' }, { fixed: '1.27.5' }]),
      std([{ fixed: '1.25.9' }], 'toolchain'),
      std([{ introduced: '1.28.0' }, { introduced: '1.29.0' }]),
      { package: { name: 'golang.org/x/net' }, ranges: [{ type: 'SEMVER', events: [{ fixed: '0.9.0' }] }] },
      { package: { name: 'stdlib' }, ranges: [{ type: 'GIT', events: [{ fixed: 'abc' }] }] },
      { package: { name: 'stdlib' } },
      'junk',
    ]), entry) as { advisory: Advisory };
    assert.deepEqual(part.advisory, {
      id: 'GO-2026-0001',
      revision: TIME,
      ranges: [
        { component: 'stdlib', introduced: '1.26.0-0', fixed: '1.26.4' },
        { component: 'stdlib', introduced: '1.27.0-0', fixed: '1.27.5' },
        { component: 'toolchain', introduced: '0', fixed: '1.25.9' },
        { component: 'stdlib', introduced: '1.28.0', fixed: null },
        { component: 'stdlib', introduced: '1.29.0', fixed: null },
      ],
      fixVersions: ['1.26.4', '1.27.5', '1.25.9'],
      link: 'https://pkg.go.dev/vuln/GO-2026-0001',
      cves: ['CVE-2026-1111'],
      severity: null,
      notice: null,
    });
  });

  it('has no CVE ids without aliases', () => {
    const text = JSON.stringify({ id: entry.id, affected: [std([{ introduced: '0' }, { fixed: '1.2' }])] });
    assert.deepEqual((entries.parse(text, entry) as { advisory: Advisory }).advisory.cves, []);
  });

  it('leaves out a withdrawn entry and one with only other modules', () => {
    assert.deepEqual(entries.parse(osv([std([{ fixed: '1.2.3' }])], { withdrawn: TIME }), entry), { advisory: null });
    const other = { package: { name: 'golang.org/x/net' }, ranges: [{ type: 'SEMVER', events: [{ fixed: '0.9.0' }] }] };
    assert.deepEqual(entries.parse(osv([other]), entry), { advisory: null });
  });

  const unusable: Array<[string, string]> = [
    ['another id', JSON.stringify({ id: 'GO-2026-0002', affected: [] })],
    ['not JSON', 'x'],
    ['no affected list', JSON.stringify({ id: entry.id })],
    ['a bad introduced version', osv([std([{ introduced: 'latest' }])])],
    ['a bad fixed version', osv([std([{ fixed: '1.2.3; rm' }])])],
    ['a non-object event', osv([std(['x'])])],
  ];
  for (const [label, text] of unusable) it(`is unusable with ${label}`, () => assert.equal(entries.parse(text, entry), null));
});

describe('the Go combine', () => {
  it('has no releases or lines, and only advisories', () => {
    const data = goSource.combine([[{ id: 'GO-2026-0001', revision: TIME }]], null);
    assert.deepEqual(data, { releases: [], lines: [], advisories: [] });
  });
});
