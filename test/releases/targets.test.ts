import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { advance, type UpgradeData } from '../../src/releases/targets.ts';

const dated = { language: 'node' } as const;
const go = { language: 'go', absenceEnds: true } as const;
const T0 = '2026-12-23T10:00:00.000Z';
const at = (days: number, from = T0) => new Date(Date.parse(from) + days * 86_400_000).toISOString();
const part = (candidates: string[], ...support: Array<[string, string | null]>) => ({ candidates, support: support.map(([line, end]) => ({ line, end })) });

describe('advance', () => {
  it('numbers the target of the first read and gives lines already ended no number', () => {
    const result = advance(null, part(['24', '22'], ['24', '2028-04-30'], ['22', '2027-04-30'], ['18', '2025-04-30'], ['16', null]), dated, T0, 0);
    assert.equal(result?.sequence, 1);
    assert.deepEqual(result?.data.targets, [{ line: '24', since: T0, notice: 1 }]);
    assert.deepEqual(result?.data.ends, [{ line: '18', end: '2025-04-30', notice: null }]);
    assert.equal(result?.data.readAt, T0);
  });

  it('keeps the 7-day wait for a candidate that first appears after a read without a target', () => {
    const empty = advance(null, part([], ['24', '2028-04-30'], ['18', '2025-04-30']), dated, T0, 0) as { data: UpgradeData; sequence: number };
    const early = advance(empty.data, part(['24'], ['24', '2028-04-30'], ['18', '2025-04-30']), dated, at(1), 0) as { data: UpgradeData; sequence: number };
    assert.deepEqual(early.data.targets, []);
    assert.equal(early.sequence, 0);
    const later = advance(early.data, part(['24'], ['24', '2028-04-30'], ['18', '2025-04-30']), dated, at(8), 0);
    assert.deepEqual(later?.data.targets, [{ line: '24', since: at(8), notice: 1 }]);
    assert.deepEqual(later?.data.ends, [{ line: '18', end: '2025-04-30', notice: null }]);
  });

  it('stores nothing for a first failure', () => {
    assert.equal(advance(null, null, dated, T0, 3), null);
  });

  it('waits 7 days for a line that appears after the first read', () => {
    const first = advance(null, part(['24'], ['24', '2028-04-30']), dated, T0, 0) as { data: UpgradeData; sequence: number };
    const both = part(['26', '24'], ['26', '2029-04-30'], ['24', '2028-04-30']);
    const seen = advance(first.data, both, dated, at(1), 1) as { data: UpgradeData; sequence: number };
    assert.deepEqual(seen.data.candidates, [{ line: '26', seen: at(1) }, { line: '24', seen: T0 }]);
    assert.equal(seen.data.targets.length, 1);
    const six = advance(seen.data, both, dated, at(7 - 1e-9 + 0, at(1)).replace(/.$/, 'Z'), 1) as { data: UpgradeData; sequence: number };
    assert.equal(six.data.targets.length, 1);
    const seven = advance(seen.data, both, dated, at(7, at(1)), 1) as { data: UpgradeData; sequence: number };
    assert.deepEqual(seven.data.targets.at(-1), { line: '26', since: at(8), notice: 2 });
    assert.equal(seven.sequence, 2);
  });

  it('moves to the newest eligible candidate, never backwards, and drops a line no longer listed', () => {
    const first = advance(null, part(['24'], ['24', null]), dated, T0, 0) as { data: UpgradeData; sequence: number };
    const mid = advance(first.data, part(['24', '25', '26'], ['26', null]), dated, at(1), 1) as { data: UpgradeData; sequence: number };
    const later = advance(mid.data, part(['22', '24', '25', '26'], ['26', null]), dated, at(9), 1) as { data: UpgradeData; sequence: number };
    assert.deepEqual(later.data.targets.map(({ line }) => line), ['24', '26']);
    const gone = advance(later.data, part(['22', '24'], ['26', null]), dated, at(20), 2) as { data: UpgradeData; sequence: number };
    assert.deepEqual(gone.data.targets.map(({ line }) => line), ['24', '26']);
    assert.deepEqual(gone.data.candidates.map(({ line }) => line), ['22', '24']);
    assert.equal(gone.sequence, 2);
  });

  it('numbers an end once when a date has passed: full dates and months', () => {
    const first = advance(null, part(['26'], ['26', '2029-04-30'], ['24', '2026-12-31'], ['3', '2026-12']), dated, T0, 0) as { data: UpgradeData; sequence: number };
    assert.deepEqual(first.data.ends, []);
    const passedDay = advance(first.data, part(['26'], ['26', '2029-04-30'], ['24', '2026-12-31'], ['3', '2026-12']), dated, '2027-01-01T00:00:00.000Z', 1) as { data: UpgradeData; sequence: number };
    assert.deepEqual(passedDay.data.ends, [{ line: '3', end: '2026-12', notice: 2 }, { line: '24', end: '2026-12-31', notice: 3 }]);
    const again = advance(passedDay.data, part(['26'], ['26', '2029-04-30'], ['24', '2027-12-31']), dated, '2027-02-01T00:00:00.000Z', 3) as { data: UpgradeData; sequence: number };
    assert.equal(again.sequence, 3);
    assert.equal(again.data.ends.length, 2);
  });

  it('does not end the target or a newer line, and Java has no ends', () => {
    const first = advance(null, part(['25'], ['25', null], ['21', null], ['17', null]), dated, T0, 0) as { data: UpgradeData; sequence: number };
    const later = advance(first.data, part(['25'], ['25', null], ['21', null], ['17', null]), dated, at(40), 1) as { data: UpgradeData; sequence: number };
    assert.deepEqual(later.data.ends, []);
    const newer = advance(null, part(['24'], ['24', '2020-01-01'], ['26', '2020-01-01']), dated, T0, 0) as { data: UpgradeData; sequence: number };
    assert.deepEqual(newer.data.ends, []);
  });

  it('ends a Go line on the day it is first seen missing', () => {
    const first = advance(null, part(['1.27', '1.26'], ['1.27', null], ['1.26', null]), go, T0, 0) as { data: UpgradeData; sequence: number };
    assert.deepEqual(first.data.ends, []);
    const missing = advance(first.data, part(['1.28', '1.27'], ['1.28', null], ['1.27', null]), go, at(10), 1) as { data: UpgradeData; sequence: number };
    assert.deepEqual(missing.data.ends, [{ line: '1.26', end: at(10).slice(0, 10), notice: 2 }]);
    assert.deepEqual(missing.data.targets.map(({ line }) => line), ['1.27']);
    const later = advance(missing.data, part(['1.28', '1.27'], ['1.28', null], ['1.27', null]), go, at(20), 2) as { data: UpgradeData; sequence: number };
    assert.deepEqual(later.data.support.find(({ line }) => line === '1.26'), { line: '1.26', end: at(10).slice(0, 10) });
    assert.equal(later.sequence, 3);
    assert.deepEqual(later.data.targets.map(({ line }) => line), ['1.27', '1.28']);
    assert.deepEqual(later.data.ends.length, 1);
  });

  it('keeps the record on a failure, re-evaluates it and does not move readAt', () => {
    const first = advance(null, part(['24'], ['24', null], ['18', '2027-01-15']), dated, T0, 0) as { data: UpgradeData; sequence: number };
    const added = advance(first.data, part(['24', '26'], ['26', null], ['24', null], ['18', '2027-01-15']), dated, at(1), 1) as { data: UpgradeData; sequence: number };
    const failed = advance(added.data, null, dated, '2027-01-20T00:00:00.000Z', 1) as { data: UpgradeData; sequence: number };
    assert.equal(failed.data.readAt, at(1));
    assert.deepEqual(failed.data.support, added.data.support);
    assert.deepEqual(failed.data.targets.map(({ line }) => line), ['24', '26']);
    assert.deepEqual(failed.data.ends, [{ line: '18', end: '2027-01-15', notice: 3 }]);
    assert.equal(failed.sequence, 3);
  });

  it('gives no target when no line is eligible and no previous record had one', () => {
    const result = advance(null, part([], ['24', null]), dated, T0, 0) as { data: UpgradeData; sequence: number };
    assert.deepEqual(result.data.targets, []);
    assert.deepEqual(result.data.ends, []);
  });
});
