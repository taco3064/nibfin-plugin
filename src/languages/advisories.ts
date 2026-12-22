/*
 * Decides which declared Go and Python versions the stored advisories show as affected. An advisory
 * lists affected ranges of the standard library or the runtime (`stdlib` and `toolchain` for Go,
 * `cpython` for Python). A range is half-open (`introduced` up to a `fixed` version), inclusive (up
 * to a `last` affected version, which is also how one single version is stored) or open-ended
 * (neither is set: every later version is affected). The upgrade a request asks for is the lowest
 * stable version of the declared line that lies outside the ranges of every advisory of the
 * language, whether or not that advisory affects the declaration or was raised before, so that the
 * request never names a version another advisory shows as affected. Candidates are the stable
 * `fixed` versions above the declared one, since the data names no other version. When the line has
 * none but a later line does, the finding can only be fixed by moving to another line. Pre-release
 * bounds are compared through their release part, and a pre-release is never named as a fix.
 */
import type { Advisory, Language, LanguageData } from '../releases/source.ts';
import type { Fix, Group } from './affected.ts';
import { byLanguageVersion, raisedKey } from './affected.ts';
import { lineOf, type Declaration, type Parts } from './declarations.ts';
import { endedKey } from './ended.ts';
import { compareParts, parseBound, type Bound } from './versions.ts';

/** The ranges of each language that belong to the standard library or the runtime. */
const COMPONENTS: Partial<Record<Language, string[]>> = { go: ['stdlib', 'toolchain'], python: ['cpython'] };

type Range = { advisory: string; introduced: Bound; fixed: Bound | null; last: Bound | null };

/** The matching ranges of every advisory of the language; null when one cannot be read, so nothing is compared with an incomplete set. */
function rangesOf(language: Language, advisories: Advisory[]): Range[] | null {
  const components = COMPONENTS[language] as string[];
  const found: Range[] = [];
  for (const { id, ranges } of advisories) {
    for (const range of ranges.filter(({ component }) => components.includes(component))) {
      const introduced = parseBound(language, range.introduced);
      const fixed = range.fixed === null ? null : parseBound(language, range.fixed);
      const last = range.last === undefined ? null : parseBound(language, range.last);
      if (!introduced || (range.fixed !== null && !fixed) || (range.last !== undefined && !last)) return null;
      found.push({ advisory: id, introduced, fixed, last });
    }
  }
  return found;
}

/** Whether the plain version `version` lies in the range. */
function inside(version: Parts, { introduced, fixed, last }: Range): boolean {
  if (compareParts(version, introduced.parts) < 0) return false;
  if (fixed) return compareParts(version, fixed.parts) < 0;
  if (last) return compareParts(version, last.parts) < (last.pre ? 0 : 1);
  return true;
}

/** The stable fix versions of the ranges that are above `top`. */
const stableAbove = (ranges: Range[], top: Parts): Parts[] =>
  ranges.flatMap(({ fixed }) => (fixed && !fixed.pre && compareParts(fixed.parts, top) > 0 ? [fixed.parts] : []));

type Decided = {
  /** The lowest version of the declared line outside every range. */
  upgrade: Parts | null;
  /** The lowest version of a later line outside every range, when the declared line has none. */
  otherLine: Parts | null;
  /** The advisories that affect the declaration and have a stable fix above it, with their lowest such fix. */
  considered: { id: string; fix: Parts }[];
};

function decide(language: Language, line: string, top: Parts, ranges: Range[]): Decided | null {
  const considered = new Map<string, Parts>();
  for (const { advisory } of ranges.filter((range) => inside(top, range))) {
    const fixes = stableAbove(ranges.filter((range) => range.advisory === advisory), top).sort(compareParts);
    const lowest = fixes[0];
    if (lowest) considered.set(advisory, lowest);
  }
  if (!considered.size) return null;
  const free = stableAbove(ranges, top).sort(compareParts).filter((candidate) => !ranges.some((range) => inside(candidate, range)));
  return {
    upgrade: free.find((candidate) => lineOf(language, candidate) === line) ?? null,
    otherLine: free.find((candidate) => lineOf(language, candidate) !== line) ?? null,
    considered: [...considered].map(([id, fix]) => ({ id, fix })),
  };
}

const newest = (a: string, b: string): number => b.localeCompare(a, 'en', { numeric: true });

/** A declaration the advisories can decide, with the ranges of its language. */
type Candidate = { declared: Declaration; top: Parts; advisories: Advisory[]; decided: Decided };

/** The decided results of the Go and Python declarations; a line that has ended is left out when `skipEnded` is set. */
function results(declarations: Declaration[], data: LanguageData[], today: string, skipEnded: boolean): Candidate[] {
  const out: Candidate[] = [];
  const cache = new Map<Language, Range[] | null>();
  for (const declared of declarations) {
    const { language, line, top } = declared;
    const source = data.find((entry) => entry.language === language);
    if (!source || top === null || !COMPONENTS[language]) continue;
    const end = source.lines.find((entry) => entry.line === line)?.end;
    if (skipEnded && end && end < today) continue;
    const advisories = source.advisories ?? [];
    if (!cache.has(language)) cache.set(language, rangesOf(language, advisories));
    const ranges = cache.get(language);
    const decided = ranges ? decide(language, line, top, ranges) : null;
    if (decided) out.push({ declared, top, advisories, decided });
  }
  return out;
}

/** The item of a request that one advisory gives. */
function item(advisories: Advisory[], id: string, fix: Parts): Fix {
  const { link, cves, severity } = advisories.find((advisory) => advisory.id === id) as Advisory;
  return { version: id, date: '', fix: fix.join('.'), announcement: link, cves, severity, advisory: true };
}

/** The groups of Go and Python declarations that a not yet raised advisory affects, when their own line has a fix. */
export function advisoryGroups(declarations: Declaration[], data: LanguageData[], today: string, raised: ReadonlySet<string>): Group[] {
  const groups = new Map<string, Group>();
  for (const { declared, advisories, decided } of results(declarations, data, today, true)) {
    if (!decided.upgrade) continue;
    const { language, version, line, path } = declared;
    const items = decided.considered.filter(({ id }) => !raised.has(raisedKey(language, id)));
    if (!items.length) continue;
    const key = `${language}:${version}`;
    const known = groups.get(key);
    if (known) {
      known.paths.push(path);
      continue;
    }
    const releases = items.map(({ id, fix }) => item(advisories, id, fix)).sort((a, b) => newest(a.version, b.version));
    groups.set(key, { language, version, line, paths: [path], releases, upgrade: decided.upgrade.join('.'), omitted: 0 });
  }
  return [...groups.values()]
    .map((group) => ({ ...group, paths: [...new Set(group.paths)].sort() }))
    .sort(byLanguageVersion);
}

/** A version line of Go or Python whose declarations can only be fixed by moving to another line. */
export type Unfixed = {
  language: Language;
  line: string;
  /** Every declaring file and version, sorted. */
  declared: { path: string; version: string }[];
  /** The lowest version of a later line that lies outside every affected range; the highest among the declarations. */
  fix: string;
  /** The advisories that affect the declarations, newest first, each with its lowest fix above the declared version. */
  advisories: Fix[];
};

/** The lines of the declarations that only another line fixes, once per language and line, leaving out those in `raisedLines`. */
export function unfixedLines(declarations: Declaration[], data: LanguageData[], today: string, raisedLines: ReadonlySet<string>): Unfixed[] {
  const lines = new Map<string, { entry: Unfixed; fix: Parts; fixes: Map<string, Parts> }>();
  for (const { declared, advisories, decided } of results(declarations, data, today, false)) {
    const { language, line, path, version } = declared;
    const key = endedKey(language, line);
    if (decided.upgrade || !decided.otherLine || raisedLines.has(key)) continue;
    let known = lines.get(key);
    if (!known) {
      known = { entry: { language, line, declared: [], fix: '', advisories: [] }, fix: decided.otherLine, fixes: new Map() };
      lines.set(key, known);
    }
    // Every declaration of a line is searched against the same ranges, so they all get the same other-line fix.
    if (!known.entry.declared.some((entry) => entry.path === path && entry.version === version)) known.entry.declared.push({ path, version });
    for (const { id, fix } of decided.considered) {
      const before = known.fixes.get(id);
      if (!before || compareParts(fix, before) < 0) known.fixes.set(id, fix);
    }
    known.entry.advisories = [...known.fixes].map(([id, fix]) => item(advisories, id, fix)).sort((a, b) => newest(a.version, b.version));
  }
  return [...lines.values()]
    .map(({ entry, fix }) => ({
      ...entry,
      fix: fix.join('.'),
      declared: entry.declared.sort((a, b) => a.path.localeCompare(b.path) || a.version.localeCompare(b.version)),
    }))
    .sort((a, b) => a.language.localeCompare(b.language) || a.line.localeCompare(b.line, 'en', { numeric: true }));
}
