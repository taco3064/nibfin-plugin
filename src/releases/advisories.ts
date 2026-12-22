/*
 * Logic shared by the advisory sources (Go and Python): which entries of an index changed since the
 * last read, how the re-read entries join the kept ones, and the strict patterns for what is stored.
 */
import type { Advisory, LanguageData } from './source.ts';

/** One row of a source's index: an advisory and the revision that marks its last change. */
export type IndexEntry = { id: string; revision: string };

/** What an entry step stores: the advisory, or null when the source leaves it out (withdrawn, or not ours). */
export type Parsed = { advisory: Advisory | null };

export const CVE_ID = /^CVE-\d{4}-\d{4,}$/;
export const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
export const SEVERITIES = ['low', 'medium', 'high', 'critical'];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The distinct values, in order. */
export const distinct = (values: string[]): string[] => [...new Set(values)];

/** The entries whose id is not in the previous advisories, or whose revision differs. */
export function changed(index: IndexEntry[], previous: LanguageData | null): IndexEntry[] {
  const known = new Map((previous?.advisories ?? []).map((advisory) => [advisory.id, advisory.revision]));
  return index.filter(({ id, revision }) => known.get(id) !== revision);
}

/**
 * One list in index order: previous advisories still listed with the same revision are kept, re-read
 * ones are replaced, and ids no longer listed or left out by the parser are dropped.
 */
export function merge(index: IndexEntry[], parsed: Parsed[], previous: LanguageData | null): Advisory[] {
  const read = new Map<string, Advisory>();
  for (const { advisory } of parsed) if (advisory) read.set(advisory.id, advisory);
  const kept = new Map((previous?.advisories ?? []).map((advisory) => [advisory.id, advisory]));
  const advisories: Advisory[] = [];
  for (const { id, revision } of index) {
    const old = kept.get(id);
    const advisory = read.get(id) ?? (old?.revision === revision ? old : undefined);
    if (advisory) advisories.push(advisory);
  }
  return advisories;
}
