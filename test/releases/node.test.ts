import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nodeSource } from '../../src/releases/node.ts';
import type { SourceStep } from '../../src/releases/source.ts';

const [index, schedule] = nodeSource.steps as [SourceStep, SourceStep];

const entry = (version: string, security: unknown = false, date: unknown = '2026-01-02') => ({ version, date, security });

describe('the Node.js index step', () => {
  it('keeps security releases and the newest release of each line, and skips pre-releases', () => {
    const part = index.parse(JSON.stringify([
      entry('v27.0.0-alpha.0.4.0'),
      entry('v26.15.0', true, '2026-12-07'),
      entry('v26.9.1'),
      entry('v26.15.1', false, '2026-12-08'),
      entry('v0.12.18', true),
      entry('v0.10.1'),
      entry('v0.12.2'),
      { version: 7 },
      'junk',
    ]));
    assert.deepEqual(part, {
      security: [
        { version: '26.15.0', line: '26', date: '2026-12-07' },
        { version: '0.12.18', line: '0.12', date: '2026-01-02' },
      ],
      latest: [
        { version: '26.15.1', line: '26', date: '2026-12-08' },
        { version: '0.12.18', line: '0.12', date: '2026-01-02' },
        { version: '0.10.1', line: '0.10', date: '2026-01-02' },
      ],
    });
  });

  it('is unusable when the format changed', () => {
    for (const text of [
      'not json',
      '{}',
      '[]',
      JSON.stringify([entry('v27.0.0-rc.1')]),
      JSON.stringify([entry('v26.0.0'), entry('v26.1.0', 'yes')]),
      JSON.stringify([entry('v26.0.0', false, '2026/01/02')]),
      JSON.stringify([entry('v26.0.0', false, 20260102)]),
    ]) assert.equal(index.parse(text), null);
  });
});

describe('the Node.js schedule step', () => {
  it('reads each line with its end date, or none', () => {
    const part = schedule.parse(JSON.stringify({
      'v0.8': { start: '2012-01-01', end: '2016-01-01' },
      'v4': { end: 'soon' },
      'v24': { end: '2028-04-30' },
      'v25': 'odd',
      'other': { end: '2030-01-01' },
    }));
    assert.deepEqual(part, [
      { line: '0.8', end: '2016-01-01' },
      { line: '4', end: null },
      { line: '24', end: '2028-04-30' },
      { line: '25', end: null },
    ]);
  });

  it('is unusable when the format changed', () => {
    for (const text of ['x', '[]', 'null', '{"other":{}}']) assert.equal(schedule.parse(text), null);
  });
});

describe('the Node.js combine', () => {
  it('lists security releases and latest releases with their lines', () => {
    const data = nodeSource.combine([
      {
        security: [{ version: '24.1.0', line: '24', date: '2026-01-01' }, { version: '4.0.1', line: '4', date: '2016-01-01' }],
        latest: [{ version: '24.1.0', line: '24', date: '2026-01-01' }, { version: '30.0.0', line: '30', date: '2026-12-01' }],
      },
      [{ line: '24', end: '2028-04-30' }, { line: '4', end: '2018-04-30' }],
    ], null);
    assert.deepEqual(data?.releases.map(({ version, security, fixVersions }) => [version, security, fixVersions]), [
      ['24.1.0', true, ['24.1.0']],
      ['4.0.1', true, ['4.0.1']],
      ['30.0.0', false, []],
    ]);
    assert.equal(data?.releases[0]?.announcement, 'https://nodejs.org/en/blog/release/v24.1.0');
    assert.deepEqual(data?.releases[0]?.cves, []);
    assert.equal(data?.releases[0]?.severity, null);
    assert.deepEqual(data?.lines, [
      { line: '24', end: '2028-04-30' },
      { line: '4', end: '2018-04-30' },
      { line: '30', end: null },
    ]);
  });
});
