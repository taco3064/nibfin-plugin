import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { TARGETS, type TargetSource } from '../../src/releases/target-sources.ts';

const of = (language: string): TargetSource => TARGETS.find((source) => source.language === language) as TargetSource;
const DAY = '2026-12-23';

describe('the target sources', () => {
  it('are six fixed public https urls', () => {
    assert.deepEqual(TARGETS.map(({ language }) => language), ['node', 'dotnet', 'php', 'python', 'go', 'java']);
    for (const { url } of TARGETS) assert.match(url, /^https:\/\//);
    assert.equal(of('go').absenceEnds, true);
  });

  it('read every source as unusable on text that is not its structure', () => {
    for (const { parse } of TARGETS) {
      assert.equal(parse('not json', DAY), null);
      assert.equal(parse('null', DAY), null);
      assert.equal(parse('{}', DAY), null);
      assert.equal(parse('[]', DAY), null);
    }
    assert.equal(of('java').parse('{"available_lts_releases":[8,"x"]}', DAY), null);
    assert.equal(of('java').parse('{"available_lts_releases":[0]}', DAY), null);
  });

  it('node: a line is a candidate only from its long-term support date and while supported', () => {
    const schedule = {
      'v27': { start: '2027-04-22', lts: '2027-10-20', end: '2030-04-30' },
      'v26': { start: '2026-05-05', lts: '2026-10-28', end: '2029-04-30' },
      'v25': { start: '2025-10-15', end: '2026-06-01' },
      'v24': { start: '2025-05-06', lts: '2025-10-28', end: '2026-12-01' },
      'v22': { start: '2024-04-24', lts: '2024-10-29', end: 'bad' },
      'v0.12': { start: '2015-02-06', lts: '2015-03-01', end: '2016-04-01' },
      'bad': { start: '2020-01-01' },
      'v30': 'x',
    };
    assert.deepEqual(of('node').parse(JSON.stringify(schedule), DAY), {
      candidates: ['26', '22'],
      support: [
        { line: '27', end: '2030-04-30' },
        { line: '26', end: '2029-04-30' },
        { line: '25', end: '2026-06-01' },
        { line: '24', end: '2026-12-01' },
        { line: '22', end: null },
        { line: '0.12', end: '2016-04-01' },
      ],
    });
    assert.equal(of('node').parse(JSON.stringify({ v26: { start: '2026-02-30', lts: '2026-10-28' } }), DAY)?.candidates.length, 0);
    for (const bad of ['2026-13-01', '2026-00-10', '2026-12-32']) assert.equal(of('node').parse(JSON.stringify({ v26: { start: bad, lts: bad, end: bad } }), DAY)?.candidates.length, 0);
  });

  it('dotnet: only an active long-term support line with a plain latest release', () => {
    const index = { 'releases-index': [
      { 'channel-version': '11.0', 'latest-release': '11.0.1', 'release-type': 'sts', 'support-phase': 'active' },
      { 'channel-version': '10.0', 'latest-release': '10.0.16', 'release-type': 'lts', 'support-phase': 'active', 'eol-date': '2028-11-14' },
      { 'channel-version': '9.0', 'latest-release': '9.0.1', 'release-type': 'lts', 'support-phase': 'maintenance', 'eol-date': 'x' },
      { 'channel-version': '12.0', 'latest-release': '12.0.0-preview.1', 'release-type': 'lts', 'support-phase': 'active' },
      { 'channel-version': '13.0', 'latest-release': '13.0.0', 'release-type': 'lts', 'support-phase': 'preview' },
      { 'channel-version': '6.0', 'latest-release': '6.0.1', 'release-type': 'lts', 'support-phase': 'eol', 'eol-date': '2024-11-12' },
      { 'channel-version': 'x' },
      'bad',
    ] };
    const part = of('dotnet').parse(JSON.stringify(index), DAY);
    assert.deepEqual(part?.candidates, ['10.0', '9.0']);
    assert.deepEqual(part?.support.slice(0, 3), [{ line: '11.0', end: null }, { line: '10.0', end: '2028-11-14' }, { line: '9.0', end: null }]);
    assert.equal(of('dotnet').parse('{"releases-index":"x"}', DAY), null);
  });

  it('php: stable and security branches with a plain latest release; the end is the security end date', () => {
    const branches = [
      { branch: '8.6', latest: '8.6.1', state: 'stable', security_support_end: '2030-12-31T00:00:00+00:00' },
      { branch: '8.5', latest: '8.5.2', state: 'security', security_support_end: 'x' },
      { branch: '8.4', latest: '8.4.1', state: 'security' },
      { branch: '8.1', latest: '8.1.9', state: 'eol', security_support_end: '2025-12-31T00:00:00+00:00' },
      { branch: '8.7', latest: '8.7.0RC1', state: 'stable' },
      { branch: '8.3', latest: '8.3.1', state: null },
      { branch: 'x' },
      7,
    ];
    const part = of('php').parse(JSON.stringify(branches), DAY);
    assert.deepEqual(part?.candidates, ['8.6', '8.5', '8.4']);
    assert.deepEqual(part?.support[0], { line: '8.6', end: '2030-12-31' });
    assert.deepEqual(part?.support[1], { line: '8.5', end: null });
  });

  it('python: bugfix and security lines whose first release has come', () => {
    const cycle = {
      3.16: { status: 'feature', first_release: '2027-10-06', end_of_life: '2032-10' },
      3.15: { status: 'bugfix', first_release: '2026-10-09', end_of_life: '2031-10' },
      3.14: { status: 'bugfix', first_release: '2027-10-09', end_of_life: '2031-13' },
      3.13: { status: 'security', first_release: '2024-10-07', end_of_life: 'x' },
      3.9: { status: 'end-of-life', first_release: '2020-10-05', end_of_life: '2025-10' },
      x: {},
      3.1: 'x',
    };
    const part = of('python').parse(JSON.stringify(cycle), DAY);
    assert.deepEqual(part?.candidates, ['3.15', '3.13']);
    assert.deepEqual(part?.support.map(({ line, end }) => [line, end]), [['3.16', '2032-10'], ['3.15', '2031-10'], ['3.14', null], ['3.13', null], ['3.9', '2025-10']]);
  });

  it('go: the stable lines the list names, without dates', () => {
    const list = [{ version: 'go1.27.5', stable: true }, { version: 'go1.26.12', stable: true }, { version: 'go1.26', stable: true }, { version: 'go1.28rc1', stable: true }, { version: 'go1.29.0', stable: false }, { version: 5 }, 'x'];
    assert.deepEqual(of('go').parse(JSON.stringify(list), DAY), { candidates: ['1.27', '1.26'], support: [{ line: '1.27', end: null }, { line: '1.26', end: null }] });
    assert.equal(of('go').parse(JSON.stringify([{ version: 'go1.28rc1', stable: false }]), DAY), null);
  });

  it('java: the long-term support lines', () => {
    assert.deepEqual(of('java').parse('{"available_lts_releases":[8,17,25],"most_recent_lts":25}', DAY), {
      candidates: ['8', '17', '25'],
      support: [{ line: '8', end: null }, { line: '17', end: null }, { line: '25', end: null }],
    });
    assert.equal(of('java').parse('{"available_lts_releases":[]}', DAY), null);
  });
});
