/*
 * The .NET release source. `releases-index.json` of dotnet/core lists every version line with its
 * end-of-support date and its latest release (with a `security` flag for that release). The
 * `releases.json` of a line lists its releases, each with a `security` flag and its CVE ids. Those
 * files are large (up to about 1.7 MB), so only the lines that are supported or ended within the
 * last year are read, one per step, newest first and at most `MAX_LINES`; the other lines are
 * recorded from the index alone. No source gives a severity. Only values that match strict patterns
 * are kept, and the follow-up URLs and the announcement links are built from validated values, never
 * copied from a source.
 */
import type { Line, Release, ReleaseSource, SourceStep } from './source.ts';

const INDEX_URL = 'https://raw.githubusercontent.com/dotnet/core/main/release-notes/releases-index.json';
const LINE = /^\d+\.\d+$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
/** A stable SDK version: the patch has the feature band in its hundreds. */
const SDK = /^\d{1,6}\.\d{1,6}\.\d{3,6}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CVE = /^CVE-\d{4}-\d{4,}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A line that ended longer ago than this is not read. */
const RECENT_MS = 365 * DAY_MS;
/** The most `releases.json` files read in one read. */
const MAX_LINES = 6;

type Entry = { version: string; date: string };
/** A line of the index: its end date, and its latest release when that is a plain version. */
type IndexLine = { line: string; end: string | null; latest: (Entry & { security: boolean }) | null };
type IndexPart = { lines: IndexLine[] };
/** What the `releases.json` of one line gives: its stable security releases, and its newest stable release. */
type LinePart = { line: string; security: Array<Entry & { cves: string[]; sdks: string[] }>; newest: Entry };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `10.0` for 10.0.16, or null when the version is not a plain version. */
const lineOfVersion = (version: unknown): string | null => {
  const found = typeof version === 'string' ? VERSION.exec(version) : null;
  return found ? `${found[1]}.${found[2]}` : null;
};

const newer = (a: string, b: string): boolean => a.localeCompare(b, 'en', { numeric: true }) > 0;

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseIndex(text: string): IndexPart | null {
  const table = json(text);
  const list = isRecord(table) ? table['releases-index'] : null;
  if (!Array.isArray(list)) return null;
  const lines: IndexLine[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item['channel-version'] !== 'string' || !LINE.test(item['channel-version'])) continue;
    const line = item['channel-version'];
    const end = typeof item['eol-date'] === 'string' && DATE.test(item['eol-date']) ? item['eol-date'] : null;
    const version = item['latest-release'];
    if (lineOfVersion(version) !== line) {
      lines.push({ line, end, latest: null });
      continue;
    }
    const date = item['latest-release-date'];
    const security = item.security;
    if (typeof security !== 'boolean' || typeof date !== 'string' || !DATE.test(date)) return null;
    lines.push({ line, end, latest: { version: version as string, date, security } });
  }
  return lines.length ? { lines } : null;
}

function parseLine(line: string): (text: string) => LinePart | null {
  return (text) => {
    const table = json(text);
    const list = isRecord(table) ? table.releases : null;
    if (!Array.isArray(list)) return null;
    const security: LinePart['security'] = [];
    let newest: Entry | null = null;
    for (const item of list) {
      // Pre-releases, other lines and anything else that is not a plain version of the line are not recorded.
      if (!isRecord(item) || lineOfVersion(item['release-version']) !== line) continue;
      const version = item['release-version'] as string;
      const date = item['release-date'];
      const flag = item.security;
      if (typeof flag !== 'boolean' || typeof date !== 'string' || !DATE.test(date)) return null;
      if (flag) {
        const cves = Array.isArray(item['cve-list']) ? item['cve-list'] : [];
        const ids = cves.flatMap((cve) => (isRecord(cve) && typeof cve['cve-id'] === 'string' && CVE.test(cve['cve-id']) ? [cve['cve-id']] : []));
        const sdks = Array.isArray(item.sdks) ? item.sdks : [];
        const versions = sdks.flatMap((sdk) => {
          const version = isRecord(sdk) ? sdk.version : null;
          return typeof version === 'string' && SDK.test(version) && lineOfVersion(version) === line ? [version] : [];
        });
        security.push({ version, date, cves: [...new Set(ids)], sdks: [...new Set(versions)].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) });
      }
      if (!newest || newer(version, newest.version)) newest = { version, date };
    }
    return newest ? { line, security, newest } : null;
  };
}

/** The lines whose release lists are read: a stable latest release, and support that has not ended or ended within a year. */
function followUps(first: unknown, startedAt: number): SourceStep[] {
  return (first as IndexPart).lines
    .filter(({ latest, end }) => latest && (end === null || Date.parse(end) >= startedAt - RECENT_MS))
    .sort((a, b) => b.line.localeCompare(a.line, 'en', { numeric: true }))
    .slice(0, MAX_LINES)
    .map(({ line }) => ({
      name: `releases-${line}`,
      url: `https://raw.githubusercontent.com/dotnet/core/main/release-notes/${line}/releases.json`,
      parse: parseLine(line),
    }));
}

const release = (line: string, { version, date }: Entry, security: boolean, cves: string[], sdks?: string[]): Release => ({
  version,
  line,
  date,
  security,
  fixVersions: security ? [version] : [],
  announcement: `https://github.com/dotnet/core/blob/main/release-notes/${line}/${version}/${version}.md`,
  cves,
  ...(sdks ? { sdks } : {}),
  severity: null,
  notice: null,
});

export const dotnetSource: ReleaseSource = {
  language: 'dotnet',
  steps: [{ name: 'index', url: INDEX_URL, parse: parseIndex }],
  followUps,
  combine([first, ...rest]) {
    const { lines } = first as IndexPart;
    const read = new Map((rest as LinePart[]).map((part) => [part.line, part]));
    const known = new Set(lines.map(({ line }) => line));
    if (read.size !== rest.length || [...read.keys()].some((line) => !known.has(line))) return null;
    const releases: Release[] = [];
    for (const { line, latest } of lines) {
      const part = read.get(line);
      if (part) {
        for (const entry of part.security) releases.push(release(line, entry, true, entry.cves, entry.sdks));
        if (!part.security.some(({ version }) => version === part.newest.version)) releases.push(release(line, part.newest, false, []));
      } else if (latest) releases.push(release(line, latest, latest.security, []));
    }
    return { releases, lines: lines.map(({ line, end }): Line => ({ line, end })), advisories: [] };
  },
};
