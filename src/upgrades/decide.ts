/*
 * Decides which upgrade requests a repository needs (Proposal R13.30 to R13.32). Pure: it takes the
 * repository's declarations, the shared upgrade data and the records of targets already raised.
 * A language whose declarations include a line older than its current target is a finding. It is
 * `new` when that target was never raised for the repository, and `again` when it was but a
 * declared older line has reached its end since. Java has no ends in its data, so it is never
 * raised again.
 */
import { compareParts } from '../languages/versions.ts';
import type { Declaration } from '../languages/declarations.ts';
import type { Language } from '../releases/source.ts';
import type { UpgradeData } from '../releases/targets.ts';
import type { UpgradeRaised } from '../settings/upgrade-records.ts';

export type UpgradeFinding = {
  kind: 'new' | 'again';
  language: Language;
  /** The current target line. */
  target: string;
  /** When the target's support ends, as the data has it; null when it has no date. */
  targetEnd: string | null;
  /** Every declaration of the language in the repository. */
  declarations: Declaration[];
  /** The distinct declared lines, oldest first, with their end of support when the data has one. */
  lines: { line: string; end: string | null }[];
  /** The declared lines older than the target whose support has ended. */
  ended: string[];
  /** The declaring files in protected paths. */
  protectedPaths: string[];
  /** The number of the request raised for this target before, when there is one. */
  last: number | null;
};

const LANGUAGES: readonly string[] = ['node', 'php', 'dotnet', 'go', 'python', 'java'];
const numbers = (line: string): number[] => line.split('.').map(Number);

/** Whether the file is where a person has to make the new version available. */
export const isProtectedPath = (path: string): boolean => path.startsWith('.github/workflows/') || path.startsWith('.nibfin/');

export function upgradeFindings(declarations: Declaration[], data: UpgradeData[], raised: UpgradeRaised): UpgradeFinding[] {
  const found: UpgradeFinding[] = [];
  for (const record of data) {
    const current = record.targets.at(-1);
    if (!current || !LANGUAGES.includes(record.language)) continue;
    const language = record.language as Language;
    const declared = declarations.filter((declaration) => declaration.language === language);
    const older = declared.filter(({ line }) => compareParts(numbers(line), numbers(current.line)) < 0);
    if (!older.length) continue;
    const endOf = (line: string): string | null =>
      record.ends.find((known) => known.line === line)?.end ?? record.support.find((known) => known.line === line)?.end ?? null;
    const ended = [...new Set(older.map(({ line }) => line))]
      .filter((line) => record.ends.some((known) => known.line === line))
      .sort((a, b) => compareParts(numbers(a), numbers(b)));
    const before = raised[`${language}:${current.line}`];
    if (before && !ended.some((line) => !before.ends.includes(line))) continue;
    found.push({
      kind: before ? 'again' : 'new',
      language,
      target: current.line,
      targetEnd: record.support.find(({ line }) => line === current.line)?.end ?? null,
      declarations: declared,
      lines: [...new Set(declared.map(({ line }) => line))]
        .sort((a, b) => compareParts(numbers(a), numbers(b)))
        .map((line) => ({ line, end: endOf(line) })),
      ended,
      protectedPaths: [...new Set(declared.map(({ path }) => path).filter(isProtectedPath))],
      last: before?.request ?? null,
    });
  }
  return found;
}
