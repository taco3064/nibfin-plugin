import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { phpSource } from '../../src/releases/php.ts';
import type { SourceStep } from '../../src/releases/source.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const [branches] = phpSource.steps as [SourceStep];
const START = Date.parse('2026-12-22T10:00:00Z');
const follow = (part: unknown, at = START): readonly SourceStep[] => (phpSource.followUps as NonNullable<typeof phpSource.followUps>)(part, at);
const branch = (name: string, end: unknown) => ({ branch: name, security_support_end: end });
const release = (date: unknown, extra: Record<string, unknown> = {}) => ({ announcement: true, tags: [], date, ...extra });

describe('the PHP branches step', () => {
  it('keeps every branch with the date its security support ends', () => {
    assert.deepEqual(branches.parse(fixture('php-branches.json')), [
      { line: '8.6', end: '2030-12-31' },
      { line: '8.5', end: '2029-12-31' },
      { line: '8.1', end: '2025-12-31' },
      { line: '7.4', end: '2022-11-28' },
      { line: '3.0', end: '2000-10-20' },
    ]);
  });

  it('keeps a branch with a bad end date as open-ended, and skips anything else', () => {
    assert.deepEqual(
      branches.parse(JSON.stringify([branch('8.0', '2023-11-26T00:00:00+00:00'), branch('7.0', 'soon'), branch('7.1', 5), branch('7.2', '2023-11-26'), branch('x', '2026-01-01T00:00:00+00:00'), { branch: 7 }, 'junk'])),
      [{ line: '8.0', end: '2023-11-26' }, { line: '7.0', end: null }, { line: '7.1', end: null }, { line: '7.2', end: null }],
    );
  });

  it('is unusable when the format changed', () => {
    for (const text of ['not json', '{}', '[]', '[1]', '[{"branch":"x"}]']) assert.equal(branches.parse(text), null, text);
  });
});

describe('the PHP follow-up steps', () => {
  const lines = (...entries: Array<[string, string | null]>) => entries.map(([line, end]) => ({ line, end }));

  it('reads the majors that have a supported branch or one ended within a year, from validated URLs', () => {
    const steps = follow(branches.parse(fixture('php-branches.json')), START);
    assert.deepEqual(steps.map(({ name, url }) => [name, url]), [['releases-8', 'https://www.php.net/releases/?json&version=8&max=-1']]);
  });

  it('leaves out majors whose branches ended over a year ago, and reads at most two, newest first', () => {
    const part = lines(['7.4', '2022-11-28'], ['8.1', '2025-12-31'], ['5.6', '2018-12-31'], ['9.0', null], ['10.1', null]);
    assert.deepEqual(follow(part, START).map(({ name }) => name), ['releases-10', 'releases-9']);
    assert.deepEqual(follow(part, Date.parse('2026-01-02T00:00:00Z')).map(({ name }) => name), ['releases-10', 'releases-9']);
    assert.deepEqual(follow(lines(['7.4', '2022-11-28'], ['8.1', '2025-12-31']), Date.parse('2027-01-02T00:00:00Z')).map(({ name }) => name), []);
    assert.deepEqual(follow(lines(['7.4', '2022-11-28'], ['8.1', '2025-12-31']), START).map(({ name }) => name), ['releases-8']);
  });
});

describe('a PHP major step', () => {
  const [step] = follow(lines8()) as [SourceStep];

  function lines8() {
    return [{ line: '8.6', end: '2030-12-31' }];
  }

  it('keeps security releases, and the newest release of each line, with dates and announcements', () => {
    assert.deepEqual(step.parse(fixture('php-8-releases.json')), {
      major: '8',
      security: [
        { version: '8.6.1', date: '2026-12-17', announcement: true },
        { version: '8.5.14', date: '2026-12-17', announcement: true },
        { version: '8.4.29', date: '2026-12-17', announcement: true },
      ],
      latest: [
        { version: '8.6.1', date: '2026-12-17', announcement: true },
        { version: '8.5.14', date: '2026-12-17', announcement: true },
        { version: '8.4.29', date: '2026-12-17', announcement: true },
        { version: '8.0.1', date: '2021-01-07', announcement: true },
      ],
    });
  });

  it('skips versions that are not plain versions of the major, and handles a release with no announcement', () => {
    const part = step.parse(JSON.stringify({ '8.1.0RC1': release('1 Jan 2026'), '7.4.1': release('1 Jan 2026'), '8.1.1': release('1 Jan 2026', { announcement: false }) }));
    assert.deepEqual(part, { major: '8', security: [], latest: [{ version: '8.1.1', date: '2026-01-01', announcement: false }] });
  });

  it('reads the month by its first three letters in English, and nothing else', () => {
    const months = ['January', 'Feb', 'MARCH', 'apr', 'May', 'June', 'Jul', 'August', 'Sep', 'Oct', 'November', 'Dec'];
    months.forEach((month, at) => {
      const part = step.parse(JSON.stringify({ '8.1.1': release(`3 ${month} 2026`) })) as { latest: Array<{ date: string }> };
      assert.equal(part.latest[0]?.date, `2026-${String(at + 1).padStart(2, '0')}-03`);
    });
    for (const date of ['3 Foo 2026', '2026-01-03', 'Jan 3 2026', 3, null]) {
      assert.equal(step.parse(JSON.stringify({ '8.1.1': release(date) })), null, String(date));
    }
  });

  it('is unusable when the format changed', () => {
    for (const text of [
      'not json',
      '[]',
      '{"error":"Unknown version"}',
      '{}',
      '{"7.4.1":{}}',
      JSON.stringify({ '8.1.1': 'junk' }),
      JSON.stringify({ '8.1.1': release('1 Jan 2026', { tags: 'security' }) }),
    ]) assert.equal(step.parse(text), null, text);
  });
});

describe('the PHP combine step', () => {
  const first = branches.parse(fixture('php-branches.json'));
  const eight = (follow(first)[0] as SourceStep).parse(fixture('php-8-releases.json'));

  it('records security releases and the newest release of each line, and every branch with its end', () => {
    const data = phpSource.combine([first, eight], null);
    assert.deepEqual(data?.lines, first);
    assert.deepEqual(data?.releases.map(({ version, line, security, fixVersions }) => [version, line, security, fixVersions]), [
      ['8.6.1', '8.6', true, ['8.6.1']],
      ['8.5.14', '8.5', true, ['8.5.14']],
      ['8.4.29', '8.4', true, ['8.4.29']],
      ['8.0.1', '8.0', false, []],
    ]);
    assert.deepEqual(data?.releases[0], {
      version: '8.6.1',
      line: '8.6',
      date: '2026-12-17',
      security: true,
      fixVersions: ['8.6.1'],
      announcement: 'https://www.php.net/releases/8_6_1.php',
      cves: [],
      severity: null,
      notice: null,
    });
  });

  it('gives no announcement link when the source marks none', () => {
    const part = { major: '8', security: [], latest: [{ version: '8.1.1', date: '2026-01-01', announcement: false }] };
    assert.equal(phpSource.combine([first, part], null)?.releases[0]?.announcement, null);
  });

  it('records only the lines when no major was read', () => {
    assert.deepEqual(phpSource.combine([first], null)?.releases, []);
  });

  it('does not fit a major that the branches do not list', () => {
    assert.equal(phpSource.combine([first, { ...(eight as object), major: '9' }], null), null);
  });
});
