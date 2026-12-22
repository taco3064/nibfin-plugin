import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { javaSource } from '../../src/releases/java.ts';
import type { SourceStep } from '../../src/releases/source.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/java/${name}.html`, import.meta.url), 'utf8');
const DATES = ['2026-11-17', '2026-10-24', '2026-10-21', '2026-10-20', '2026-08-18', '2026-07-21', '2026-04-21', '2026-01-20'];
const [index] = javaSource.steps as [SourceStep];
const [first] = (javaSource.followUps as NonNullable<typeof javaSource.followUps>)(DATES, 0) as [SourceStep];
const BASE = 'https://openjdk.org/groups/vulnerability/advisories/';

/** The page of the 2026-11-17 fixture with one text replaced. */
const changed = (from: string | RegExp, to: string, name = 'advisory-2026-11-17'): string => {
  const text = fixture(name);
  assert.notEqual(text.replace(from, to), text);
  return text.replace(from, to);
};

describe('the Java source index', () => {
  it('lists the 8 newest dates once each, newest first, from the advisories list only', () => {
    assert.equal(index.url, BASE);
    assert.deepEqual(index.parse(fixture('index')), DATES);
  });

  it('is unusable without the marker or with fewer than 8 dates', () => {
    assert.equal(index.parse('<ul><li><a href="2026-11-17">x</a></li></ul>'), null);
    assert.equal(index.parse(fixture('index').split('<li><a href="2026-04-21">')[0] as string), null);
    assert.equal(index.parse('<h2 id="advisories">A</h2><ul><li><a href="2026-11-17">x</a></li>'), null);
  });

  it('builds each page URL from the dates of the index only', () => {
    const steps = [...javaSource.steps, ...(javaSource.followUps?.(DATES, 0) ?? [])];
    const urls = steps.slice(1).map((step) => step.url);
    assert.deepEqual(urls, DATES.map((date) => BASE + date));
    assert.deepEqual(steps.map((step) => step.name), ['index', ...DATES.map((_, at) => `advisory-${at + 1}`)]);
  });
});

describe('the Java source advisory page', () => {
  it('reads the affected updates, and the CVEs and highest score of each line', () => {
    assert.deepEqual(first.parse(fixture('advisory-2026-11-17')), {
      affected: { 27: '27.0.1.0.3', 25: '25.0.5.0.3', 21: '21.0.13.0.3', 17: '17.0.21.0.3', 11: '11.0.33', 8: '8u512' },
      lines: {
        8: { cves: ['CVE-2026-10001', 'CVE-2026-10002'], score: '7.4' },
        11: { cves: ['CVE-2026-10001'], score: '7.4' },
        17: { cves: ['CVE-2026-10001'], score: '7.4' },
        21: { cves: ['CVE-2026-10001', 'CVE-2026-10002'], score: '7.4' },
        25: { cves: ['CVE-2026-10001', 'CVE-2026-10002'], score: '7.4' },
        27: { cves: ['CVE-2026-10001', 'CVE-2026-10002', 'CVE-2026-10003'], score: '7.4' },
      },
    });
  });

  it('keeps the highest score when a later row is lower or higher', () => {
    const page = changed('5.3<br />', '9.1<br />');
    const part = first.parse(page) as { lines: Record<string, { score: string }> };
    assert.equal(part.lines[8]?.score, '9.1');
    assert.equal(part.lines[11]?.score, '7.4');
  });

  it('reads the older template, skips rows that are no CVE, and knows 7u tokens', () => {
    assert.deepEqual(first.parse(fixture('advisory-2019-04-16')), {
      affected: { 12: '12.0.0', 11: '11.0.2', 8: '8u202', 7: '7u211' },
      lines: {
        7: { cves: ['CVE-2019-2602', 'CVE-2019-2684'], score: '5.9' },
        8: { cves: ['CVE-2019-2602', 'CVE-2019-2684'], score: '5.9' },
        11: { cves: ['CVE-2019-2602'], score: '5.9' },
        12: { cves: ['CVE-2019-2602'], score: '5.9' },
      },
    });
  });

  it('gives no lines for a matrix that says None, and keeps the first token of a repeated line', () => {
    assert.deepEqual(first.parse(fixture('advisory-none')), { affected: { 25: '25.0.5', 21: '21.0.9' }, lines: {} });
  });

  it('is unusable when the layout is not the expected one', () => {
    const page = 'advisory-2026-11-17';
    assert.equal(first.parse(changed('The affected versions are', 'Affected are')), null);
    assert.equal(first.parse(changed('8u512', 'eight')), null);
    assert.equal(first.parse(changed('<h2 id="risk-matrix">', '<h2 id="matrix">')), null);
    assert.equal(first.parse(changed(/<table class="risk-matrix">/, '<div>')), null);
    assert.equal(first.parse(changed('<th>CVE ID</th>', '<th>ID</th>')), null);
    assert.equal(first.parse(changed(/<th>8<\/th><th>11<\/th><th>17<\/th><th>21<\/th><th>25<\/th><th>27<\/th>/, '<th>a</th>')), null);
    assert.equal(first.parse(changed('<td>7.4<br />', '<td>high<br />')), null);
    assert.equal(first.parse(changed('<td>3.7<br />AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:L</td>', '')), null);
    assert.equal(first.parse(changed('27.0.1.0.3, ', '')), null);
    assert.equal(first.parse(fixture(page).replace('</table>', '').replace('</table>', '')), null);
    assert.equal(first.parse(changed('</table>', '<tr><td>CVE-2026-10009</td></tr></table>')), null);
    assert.equal(first.parse(''), null);
  });
});

describe('the Java source combine', () => {
  const pages = DATES.map((_, at) => (at === 0 ? fixture('advisory-2026-11-17') : fixture('advisory-none')));
  const parts = [DATES, ...pages.map((page) => first.parse(page))];

  it('makes one record per advisory and line with the date-and-line identity', () => {
    const data = javaSource.combine(parts, null);
    assert.equal(data?.releases.length, 6);
    assert.deepEqual(data?.releases[0], {
      version: '2026-11-17:8',
      line: '8',
      date: '2026-11-17',
      security: true,
      fixVersions: [],
      fixedAfter: '8u512',
      announcement: `${BASE}2026-11-17`,
      cves: ['CVE-2026-10001', 'CVE-2026-10002'],
      severity: 'CVSS 7.4',
      notice: null,
    });
    assert.deepEqual(data?.lines.map(({ line, end }) => [line, end]), [
      ['8', null],
      ['11', null],
      ['17', null],
      ['21', null],
      ['25', null],
      ['27', null],
    ]);
  });

  it('does not fit when the page count differs from the date count', () => {
    assert.equal(javaSource.combine(parts.slice(0, -1), null), null);
  });
});
