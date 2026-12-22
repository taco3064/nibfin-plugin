/*
 * Decides which declared versions the stored release data shows as affected. A declaration is
 * affected by a security release of its own line when the highest version it allows is below that
 * release's fix version. A declaration that allows its whole line is never affected, since the line
 * already covers the fix. A fix belongs to a line by the language's line parts (the major version
 * for Node.js, major and minor for PHP). A line that has ended is left out: it needs an upgrade to another line,
 * which is not this decision.
 */
import type { LanguageData, Language, Release } from '../releases/source.ts';
import { lineOf, type Declaration, type Triple } from './declarations.ts';

/** The declarations with one declared version, and the releases that affect them. */
export type Group = {
  language: Language;
  version: string;
  line: string;
  paths: string[];
  /** Newest first. */
  releases: Release[];
  /** The highest fix version of the line among the releases. */
  upgrade: string;
  /** How many older releases the text leaves out for length. */
  omitted: number;
};

/** The key a raised release is recorded under. */
export const raisedKey = (language: Language, version: string): string => `${language}:${version}`;

const PLAIN = /^(\d+)\.(\d+)\.(\d+)$/;

const triple = (version: string): Triple | null => {
  const found = PLAIN.exec(version);
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
};

function compare(a: Triple, b: Triple): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The fix versions of `release` that belong to `line`, which a fix version follows by the language's line parts. */
const fixesOf = (release: Release, language: Language, line: string): Triple[] =>
  release.fixVersions.flatMap((fix) => {
    const parsed = triple(fix);
    return parsed && lineOf(language, parsed) === line ? [parsed] : [];
  });

/** The groups of declarations that a not yet raised security release affects, in a fixed order. */
export function findings(
  declarations: Declaration[],
  data: LanguageData[],
  today: string,
  raised: ReadonlySet<string>,
): Group[] {
  const groups = new Map<string, Group>();
  for (const declared of declarations) {
    const { language, version, line, top, path } = declared;
    const source = data.find((entry) => entry.language === language);
    if (!source || top === null) continue;
    const end = source.lines.find((entry) => entry.line === line)?.end;
    if (end && end < today) continue;
    const affecting = source.releases.filter((release) => release.security && release.line === line
      && !raised.has(raisedKey(language, release.version))
      && fixesOf(release, language, line).some((fix) => compare(top, fix) < 0));
    if (!affecting.length) continue;
    const key = `${language}:${version}`;
    const known = groups.get(key);
    if (known) {
      known.paths.push(path);
      continue;
    }
    const releases = affecting.sort((a, b) => b.date.localeCompare(a.date) || b.version.localeCompare(a.version, 'en', { numeric: true }));
    const highest = releases.flatMap((release) => fixesOf(release, language, line)).sort(compare).at(-1) as Triple;
    groups.set(key, { language, version, line, paths: [path], releases, upgrade: highest.join('.'), omitted: 0 });
  }
  return [...groups.values()]
    .map((group) => ({ ...group, paths: [...new Set(group.paths)].sort() }))
    .sort((a, b) => a.language.localeCompare(b.language) || a.version.localeCompare(b.version, 'en', { numeric: true }));
}
