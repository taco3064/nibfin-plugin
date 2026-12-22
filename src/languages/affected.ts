/*
 * Decides which declared versions the stored release data shows as affected. A declaration is
 * affected by a security release of its own line when the highest version it allows is below that
 * release's fix version. Java releases name only the newest affected update (`fixedAfter`), so a
 * declaration at or below it is affected and the fix is any later update. A .NET SDK declaration
 * is compared with the SDK versions the release ships: the one in its feature band, or else the
 * lowest one in a higher band. Go and Python advisories are decided in `advisories.ts`. A declaration that allows its whole line is never affected, since the line
 * already covers the fix. A fix belongs to a line by the language's line parts (the major version
 * for Node.js, major and minor for PHP). A line that has ended is left out: it needs an upgrade to another line,
 * which is not this decision.
 */
import type { LanguageData, Language, Release } from '../releases/source.ts';
import { lineOf, type Declaration, type Parts } from './declarations.ts';
import { compareParts, parseBound } from './versions.ts';

/** One release or advisory in a request: what it fixed, where it is announced, and how it affects the group. */
export type Fix = {
  /** The release version, the Java advisory identity, or the advisory id. */
  version: string;
  date: string;
  announcement: string | null;
  cves: string[];
  severity: string | null;
  /** The fix version shown, when it differs from `version` (a .NET SDK version, or the lowest fix of an advisory). */
  fix?: string;
  /** For Java, the newest affected update of the line. */
  after?: string;
  /** Set for a Go or Python advisory. */
  advisory?: true;
};

/** The declarations with one declared version, and the releases that affect them. */
export type Group = {
  language: Language;
  version: string;
  line: string;
  paths: string[];
  /** Newest first. */
  releases: Fix[];
  /** The highest fix version of the line among the releases; with `after` set, the update it has to be later than. */
  upgrade: string;
  /** Java: no fixed version is named, the upgrade is any update later than `upgrade`. */
  after?: true;
  /** A .NET SDK version. */
  sdk?: true;
  /** How many older releases the text leaves out for length. */
  omitted: number;
};

/** The key a raised release is recorded under. */
export const raisedKey = (language: Language, version: string): string => `${language}:${version}`;

const PLAIN = /^(\d+)\.(\d+)\.(\d+)$/;

const triple = (version: string): Parts | null => {
  const found = PLAIN.exec(version);
  return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : null;
};

/** The fix versions of `release` that belong to `line`, which a fix version follows by the language's line parts. */
const fixesOf = (release: Release, language: Language, line: string): Parts[] =>
  release.fixVersions.flatMap((fix) => {
    const parsed = triple(fix);
    return parsed && lineOf(language, parsed) === line ? [parsed] : [];
  });

/** The SDK version of a .NET release that fixes a declaration: its SDK in the declared band, or else its lowest one in a higher band. */
function sdkFix(top: Parts, release: Release): string | null {
  const band = Math.floor((top[2] as number) / 100);
  const sdks = (release.sdks ?? []).flatMap((sdk) => {
    const parts = triple(sdk);
    return parts ? [{ sdk, parts }] : [];
  })
    .filter(({ parts }) => parts[0] === top[0] && parts[1] === top[1])
    .sort((a, b) => compareParts(a.parts, b.parts));
  const bandOf = ({ parts }: { parts: Parts }) => Math.floor((parts[2] as number) / 100);
  const found = sdks.find((entry) => bandOf(entry) === band) ?? sdks.find((entry) => bandOf(entry) > band);
  return found ? found.sdk : null;
}

/** What one release gives for a declaration: the item to list and the version to upgrade to (as numbers to compare, and as text), or null when it does not affect it. */
type Hit = { item: Fix; upgrade: Parts; text: string };

function hit(declared: Declaration, release: Release): Hit | null {
  const { language, line, top, sdk } = declared as Declaration & { top: Parts };
  if (release.fixedAfter !== undefined) {
    const bound = parseBound(language, release.fixedAfter);
    if (!bound || compareParts(top, bound.parts) > 0) return null;
    return { item: { ...release, after: release.fixedAfter }, upgrade: bound.parts, text: release.fixedAfter };
  }
  if (sdk) {
    const fix = sdkFix(top, release);
    const parts = fix === null ? null : triple(fix);
    return fix === null || !parts || compareParts(top, parts) >= 0 ? null : { item: { ...release, fix }, upgrade: parts, text: fix };
  }
  const fixes = fixesOf(release, language, line);
  const highest = fixes.sort(compareParts).at(-1);
  return highest && fixes.some((fix) => compareParts(top, fix) < 0) ? { item: release, upgrade: highest, text: highest.join('.') } : null;
}

/** The groups of declarations that a not yet raised security release affects, in a fixed order. */
export function findings(
  declarations: Declaration[],
  data: LanguageData[],
  today: string,
  raised: ReadonlySet<string>,
): Group[] {
  const groups = new Map<string, Group>();
  for (const declared of declarations) {
    const { language, version, line, top, path, sdk } = declared;
    const source = data.find((entry) => entry.language === language);
    if (!source || top === null) continue;
    const end = source.lines.find((entry) => entry.line === line)?.end;
    if (end && end < today) continue;
    const hits = source.releases
      .filter((release) => release.security && release.line === line && !raised.has(raisedKey(language, release.version)))
      .flatMap((release) => hit(declared, release) ?? []);
    if (!hits.length) continue;
    const key = `${language}:${sdk ? 'sdk:' : ''}${version}`;
    const known = groups.get(key);
    if (known) {
      known.paths.push(path);
      continue;
    }
    const releases = hits.map(({ item }) => item)
      .sort((a, b) => b.date.localeCompare(a.date) || b.version.localeCompare(a.version, 'en', { numeric: true }));
    const highest = hits.sort((a, b) => compareParts(a.upgrade, b.upgrade)).at(-1) as Hit;
    const group: Group = { language, version, line, paths: [path], releases, upgrade: highest.text, omitted: 0 };
    if (hits.some(({ item }) => item.after !== undefined)) group.after = true;
    if (sdk) group.sdk = true;
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, paths: [...new Set(group.paths)].sort() }))
    .sort(byLanguageVersion);
}

/** The order of groups: by language, then by declared version. */
export const byLanguageVersion = (a: Group, b: Group): number =>
  a.language.localeCompare(b.language) || a.version.localeCompare(b.version, 'en', { numeric: true });
