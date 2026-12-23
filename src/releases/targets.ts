/*
 * The upgrade targets of a language: the version line a project should be on, since when, and the
 * lines older than it that reached their end of support. `advance` is the pure update of the stored
 * record by one read; it uses the start time of the read, never the clock, so a retried step gives
 * the same result.
 */
import type { Line } from './source.ts';
import type { TargetPart, TargetSource } from './target-sources.ts';

/** How long a line that appears after the first read of its language waits before it can be the target. */
const WAIT_MS = 7 * 24 * 60 * 60 * 1000;

type Candidate = { line: string; seen: string };
/** A line that became the target at `since`, with its number in the upgrade sequence. */
type Target = { line: string; since: string; notice: number };
/** A line older than the target that reached its end; `notice` is null for a line already ended at the first read. */
type End = { line: string; end: string; notice: number | null };

export type UpgradeData = {
  language: string;
  /** The start of the last read that gave a usable answer. */
  readAt: string;
  candidates: Candidate[];
  support: Line[];
  /** Oldest first; the last one is the current target. */
  targets: Target[];
  ends: End[];
};

/** Compares version lines such as `24`, `8.4` and `0.12` by their numeric segments. */
function compare(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let at = 0; at < left.length; at += 1) {
    // Lines of one language have the same number of segments; a missing one gives NaN and is skipped.
    const diff = (left[at] as number) - (right[at] as number);
    if (diff) return diff;
  }
  return 0;
}

/** Whether an end (`YYYY-MM-DD` or `YYYY-MM`) has passed on the day of the read. */
const passed = (end: string, day: string): boolean => (end.length === 7 ? end < day.slice(0, 7) : end < day);

/**
 * The record after a read that started at `startedAt`. `fresh` is null when the source gave nothing
 * usable: the stored candidates and dates then stay, and the 7-day and end checks still run.
 * Returns null when there is nothing to store. `sequence` is the highest upgrade number given.
 */
export function advance(
  previous: UpgradeData | null,
  fresh: TargetPart | null,
  source: Pick<TargetSource, 'language' | 'absenceEnds'>,
  startedAt: string,
  sequence: number,
): { data: UpgradeData; sequence: number } | null {
  if (!previous && !fresh) return null;
  const day = startedAt.slice(0, 10);
  const first = previous === null;
  // Lines that ended before the language had any target are baseline, like those ended at the first read.
  const baseline = first || !previous.targets.length;
  const known = new Map((previous?.candidates ?? []).map(({ line, seen }) => [line, seen]));
  const candidates = fresh ? fresh.candidates.map((line) => ({ line, seen: known.get(line) ?? startedAt })) : (previous as UpgradeData).candidates;
  let support = fresh ? fresh.support : (previous as UpgradeData).support;
  if (fresh && source.absenceEnds) {
    // A line the source stopped listing ended on the day it was first seen missing.
    const listed = new Set(fresh.support.map(({ line }) => line));
    support = [...support, ...(previous?.support ?? []).filter(({ line }) => !listed.has(line)).map(({ line, end }) => ({ line, end: end ?? day }))];
  }

  let next = sequence;
  const targets = [...(previous?.targets ?? [])];
  const eligible = candidates.filter(({ seen }) => first || Date.parse(startedAt) - Date.parse(seen) >= WAIT_MS).map(({ line }) => line).sort(compare);
  const newest = eligible.at(-1);
  if (newest !== undefined && (!targets.length || compare(newest, (targets.at(-1) as Target).line) > 0)) targets.push({ line: newest, since: startedAt, notice: ++next });

  const ends = [...(previous?.ends ?? [])];
  const current = targets.at(-1);
  if (current) {
    const done = new Set(ends.map(({ line }) => line));
    const older = [...support].sort((a, b) => compare(a.line, b.line)).filter(({ line }) => compare(line, current.line) < 0 && !done.has(line));
    for (const { line, end } of older) {
      // A source without dates records the day of absence as the end, so any end it has is a passed one.
      if (end !== null && (source.absenceEnds || passed(end, day))) ends.push({ line, end, notice: baseline ? null : ++next });
    }
  }
  return { data: { language: source.language, readAt: fresh ? startedAt : (previous as UpgradeData).readAt, candidates, support, targets, ends }, sequence: next };
}
