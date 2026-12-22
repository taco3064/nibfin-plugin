import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { dotnetSource } from '../../src/releases/dotnet.ts';
import type { SourceStep } from '../../src/releases/source.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const [index] = dotnetSource.steps as [SourceStep];
const START = Date.parse('2026-12-22T10:00:00Z');
const follow = (part: unknown, at = START): readonly SourceStep[] => (dotnetSource.followUps as NonNullable<typeof dotnetSource.followUps>)(part, at);
const entry = (line: string, extra: Record<string, unknown> = {}) => ({
  'channel-version': line,
  'latest-release': `${line}.1`,
  'latest-release-date': '2026-01-02',
  'security': false,
  'eol-date': '2028-01-01',
  ...extra,
});
const indexOf = (...entries: unknown[]) => JSON.stringify({ 'releases-index': entries });
const item = (version: string, extra: Record<string, unknown> = {}) => ({ 'release-version': version, 'release-date': '2026-01-02', 'security': false, ...extra });
const listOf = (...items: unknown[]) => JSON.stringify({ releases: items });

describe('the .NET index step', () => {
  it('keeps every line with its end date and its latest release', () => {
    const part = index.parse(fixture('dotnet-index.json'));
    assert.deepEqual(part, {
      lines: [
        { line: '11.0', end: '2028-11-14', latest: { version: '11.0.1', date: '2026-12-08', security: true } },
        { line: '10.0', end: '2028-11-14', latest: { version: '10.0.16', date: '2026-12-08', security: true } },
        { line: '9.0', end: '2026-11-10', latest: { version: '9.0.23', date: '2026-11-10', security: true } },
        { line: '8.0', end: '2026-11-10', latest: { version: '8.0.34', date: '2026-11-10', security: true } },
        { line: '3.1', end: '2022-12-13', latest: { version: '3.1.32', date: '2022-12-13', security: true } },
      ],
    });
  });

  it('keeps a line with no end date or no plain latest release, and skips anything else', () => {
    const part = index.parse(indexOf(
      entry('12.0', { 'latest-release': '12.0.0-preview.1', 'eol-date': 'soon' }),
      entry('7.0', { 'eol-date': undefined }),
      entry('6.0', { 'latest-release': 6 }),
      entry('x.y'),
      { 'channel-version': 8 },
      'junk',
    ));
    assert.deepEqual(part, {
      lines: [
        { line: '12.0', end: null, latest: null },
        { line: '7.0', end: null, latest: { version: '7.0.1', date: '2026-01-02', security: false } },
        { line: '6.0', end: '2028-01-01', latest: null },
      ],
    });
  });

  it('is unusable when the format changed', () => {
    for (const text of [
      'not json',
      '[]',
      '{}',
      indexOf(),
      indexOf('junk'),
      indexOf(entry('10.0', { security: 'yes' })),
      indexOf(entry('10.0', { security: undefined })),
      indexOf(entry('10.0', { 'latest-release-date': '2026-1-2' })),
      indexOf(entry('10.0', { 'latest-release-date': 3 })),
    ]) assert.equal(index.parse(text), null, text);
  });
});

describe('the .NET follow-up steps', () => {
  const part = index.parse(fixture('dotnet-index.json'));

  it('reads the supported lines and the lines ended within a year, newest first, from validated URLs', () => {
    const steps = follow(part);
    assert.deepEqual(steps.map(({ name, url }) => [name, url]), ['11.0', '10.0', '9.0', '8.0'].map((line) => [
      `releases-${line}`,
      `https://raw.githubusercontent.com/dotnet/core/main/release-notes/${line}/releases.json`,
    ]));
  });

  it('leaves out lines that ended over a year before the read started', () => {
    assert.deepEqual(follow(part, Date.parse('2027-11-11T00:00:00Z')).map(({ name }) => name), ['releases-11.0', 'releases-10.0']);
  });

  it('reads at most six lines, newest first by number, and skips a line with no plain latest release', () => {
    const lines = ['2.0', '10.0', '9.0', '8.0', '7.0', '6.0', '5.0', '11.0'].map((line) => entry(line));
    const many = index.parse(indexOf(entry('12.0', { 'latest-release': '12.0.0-rc.1' }), ...lines, entry('4.0', { 'eol-date': undefined })));
    assert.deepEqual(follow(many).map(({ name }) => name), ['11.0', '10.0', '9.0', '8.0', '7.0', '6.0'].map((line) => `releases-${line}`));
  });
});

describe('a .NET line step', () => {
  const [, ten] = follow(index.parse(fixture('dotnet-index.json'))) as [SourceStep, SourceStep];

  it('keeps the stable security releases with their CVE ids, and the newest release', () => {
    const part = ten?.parse(fixture('dotnet-10.0-releases.json')) as { line: string; security: Array<{ version: string; cves: string[] }>; newest: unknown };
    assert.equal(part.line, '10.0');
    assert.deepEqual(part.security.map(({ version }) => version), ['10.0.16', '10.0.15', '10.0.14', '10.0.13']);
    assert.deepEqual(part.security[0]?.cves, ['CVE-2026-133284', 'CVE-2026-133298', part.security[0]?.cves[2]]);
    assert.match(part.security[0]?.cves[2] as string, /^CVE-\d{4}-\d{4,}$/);
    assert.deepEqual(part.newest, { version: '10.0.16', date: '2026-12-08' });
  });

  it('drops CVE ids that do not match, repeated ids and a missing list', () => {
    const part = ten?.parse(listOf(
      item('10.0.2', { 'security': true, 'sdks': [{ version: '10.0.200' }, { version: '10.0.103' }, { version: '10.0.103' }, { version: '10.0.100-preview.1.1' }, { version: '9.0.300' }, { version: '10.0.9' }, { version: 5 }, 'junk'], 'cve-list': [{ 'cve-id': 'CVE-2026-0001' }, { 'cve-id': 'CVE-2026-0001' }, { 'cve-id': 'bad' }, { 'cve-id': 4 }, 'junk'] }),
      item('10.0.1', { security: true }),
      item('10.0.3', { 'security': true, 'cve-list': 'none' }),
      item('9.0.1'),
      item('10.0.4-rc.1', { security: 'junk' }),
      { 'release-version': 7 },
      'junk',
    ));
    assert.deepEqual(part, {
      line: '10.0',
      security: [
        { version: '10.0.2', date: '2026-01-02', cves: ['CVE-2026-0001'], sdks: ['10.0.103', '10.0.200'] },
        { version: '10.0.1', date: '2026-01-02', cves: [], sdks: [] },
        { version: '10.0.3', date: '2026-01-02', cves: [], sdks: [] },
      ],
      newest: { version: '10.0.3', date: '2026-01-02' },
    });
  });

  it('is unusable when the format changed', () => {
    for (const text of [
      'not json',
      '[]',
      '{}',
      '{"releases":{}}',
      listOf(),
      listOf(item('10.0.0-rc.1')),
      listOf(item('10.0.1', { security: 'yes' })),
      listOf(item('10.0.1', { 'release-date': 'today' })),
      listOf(item('10.0.1', { 'release-date': 7 })),
    ]) assert.equal(ten?.parse(text), null, text);
  });
});

describe('the .NET combine step', () => {
  const first = index.parse(fixture('dotnet-index.json'));
  const steps = follow(first);
  const ten = steps[1]?.parse(fixture('dotnet-10.0-releases.json'));

  it('records the lines that were read from their lists, and the others from the index', () => {
    const data = dotnetSource.combine([first, ten], null);
    assert.deepEqual(data?.lines, [
      { line: '11.0', end: '2028-11-14' },
      { line: '10.0', end: '2028-11-14' },
      { line: '9.0', end: '2026-11-10' },
      { line: '8.0', end: '2026-11-10' },
      { line: '3.1', end: '2022-12-13' },
    ]);
    assert.deepEqual(data?.releases.map(({ version, line, security }) => [version, line, security]), [
      ['11.0.1', '11.0', true],
      ['10.0.16', '10.0', true],
      ['10.0.15', '10.0', true],
      ['10.0.14', '10.0', true],
      ['10.0.13', '10.0', true],
      ['9.0.23', '9.0', true],
      ['8.0.34', '8.0', true],
      ['3.1.32', '3.1', true],
    ]);
    const [latest, newest] = data?.releases ?? [];
    assert.deepEqual(latest, {
      version: '11.0.1',
      line: '11.0',
      date: '2026-12-08',
      security: true,
      fixVersions: ['11.0.1'],
      announcement: 'https://github.com/dotnet/core/blob/main/release-notes/11.0/11.0.1/11.0.1.md',
      cves: [],
      severity: null,
      notice: null,
    });
    assert.equal(newest?.announcement, 'https://github.com/dotnet/core/blob/main/release-notes/10.0/10.0.16/10.0.16.md');
    assert.equal(newest?.cves.length, 3);
    assert.deepEqual(newest?.fixVersions, ['10.0.16']);
  });

  it('records the newest release of a read line that is not a security release, and the index release of an unread one that is not', () => {
    const plain = index.parse(indexOf(entry('10.0'), entry('9.0', { 'latest-release': '9.0.5' }), entry('12.0', { 'latest-release': '12.0.0-rc.1' })));
    const part = follow(plain)[0]?.parse(listOf(item('10.0.1', { security: true }), item('10.0.2'))) as unknown;
    const data = dotnetSource.combine([plain, part], null);
    assert.deepEqual(data?.releases.map(({ version, security, fixVersions }) => [version, security, fixVersions]), [
      ['10.0.1', true, ['10.0.1']],
      ['10.0.2', false, []],
      ['9.0.5', false, []],
    ]);
  });

  it('works with no read lines', () => {
    assert.equal(dotnetSource.combine([first], null)?.releases.length, 5);
  });

  it('does not fit a line that the index does not list, or a line read twice', () => {
    assert.equal(dotnetSource.combine([first, { ...(ten as object), line: '12.0' }], null), null);
    assert.equal(dotnetSource.combine([first, ten, ten], null), null);
  });
});
