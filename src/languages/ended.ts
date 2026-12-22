/*
 * Decides which declared version lines have ended and are still declared. A line counts as affected
 * when its support ended before today and the same language has a security release dated after
 * that end: nothing will fix that line, so the Owner has to move to a supported one. A line the
 * data does not know, or that has no official end date, is never judged ended. Each line is
 * raised once per repository.
 */
import type { Language, LanguageData, Release } from '../releases/source.ts';
import type { Declaration } from './declarations.ts';

export type Ended = {
  language: Language;
  line: string;
  /** The date the support of the line ended. */
  end: string;
  /** Every declaring file and version, sorted. */
  declared: { path: string; version: string }[];
  /** The newest security release of the language dated after the end. */
  release: Release;
};

/** The key an ended line is recorded under. */
export const endedKey = (language: Language, line: string): string => `${language}:${line}`;

const newest = (a: Release, b: Release): number =>
  b.date.localeCompare(a.date) || b.version.localeCompare(a.version, 'en', { numeric: true });

/** The ended lines of the declarations that are not in `raised` (`<language>:<line>`), in a fixed order. */
export function endedLines(
  declarations: Declaration[],
  data: LanguageData[],
  today: string,
  raised: ReadonlySet<string>,
): Ended[] {
  const lines = new Map<string, Ended>();
  for (const { language, line, path, version } of declarations) {
    const key = endedKey(language, line);
    if (raised.has(key)) continue;
    const known = lines.get(key);
    if (known) {
      if (!known.declared.some((entry) => entry.path === path && entry.version === version)) known.declared.push({ path, version });
      continue;
    }
    const source = data.find((entry) => entry.language === language);
    const end = source?.lines.find((entry) => entry.line === line)?.end;
    if (!source || !end || end >= today) continue;
    const release = source.releases.filter((candidate) => candidate.security && candidate.date > end).sort(newest)[0];
    if (release) lines.set(key, { language, line, end, declared: [{ path, version }], release });
  }
  return [...lines.values()]
    .map((entry) => ({ ...entry, declared: entry.declared.sort((a, b) => a.path.localeCompare(b.path) || a.version.localeCompare(b.version)) }))
    .sort((a, b) => a.language.localeCompare(b.language) || a.line.localeCompare(b.line, 'en', { numeric: true }));
}
