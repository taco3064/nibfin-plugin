/*
 * The PHP release source. `releases/branches.php` of php.net lists every branch with its
 * end-of-support dates, and `releases/?json&version=<major>&max=-1` lists every release of a major
 * version with a `security` tag. Only the majors that have a branch that is supported or ended
 * within the last year are read (newest first, at most `MAX_MAJORS`); older branches are recorded
 * with their end date only. Neither source gives CVE ids or a severity, so those stay empty. Only
 * values that match strict patterns are kept, and the follow-up URLs and the announcement links are
 * built from validated values, never copied from a source.
 */
import type { Line, Release, ReleaseSource, SourceStep } from './source.ts';

const BRANCHES_URL = 'https://www.php.net/releases/branches.php';
const BRANCH = /^(\d+)\.\d+$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const END = /^\d{4}-\d{2}-\d{2}(?=T)/;
const DATE_TEXT = /^(\d{1,2}) ([A-Za-z]{3})[A-Za-z]* (\d{4})$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 24 * 60 * 60 * 1000;
/** A branch that ended longer ago than this is not read. */
const RECENT_MS = 365 * DAY_MS;
/** The most majors read in one read. */
const MAX_MAJORS = 2;

type Entry = { version: string; date: string; announcement: boolean };
/** What the release list of one major gives: its security releases, and the newest release of each line. */
type MajorPart = { major: string; security: Entry[]; latest: Entry[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const newer = (a: string, b: string): boolean => a.localeCompare(b, 'en', { numeric: true }) > 0;

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** `17 Dec 2026` as `2026-12-17`; the month is matched by its first three letters, in English. */
function parseDate(text: unknown): string | null {
  const found = typeof text === 'string' ? DATE_TEXT.exec(text) : null;
  const month = found ? MONTHS.indexOf((found[2] as string).toLowerCase()) + 1 : 0;
  return found && month ? `${found[3]}-${String(month).padStart(2, '0')}-${(found[1] as string).padStart(2, '0')}` : null;
}

function parseBranches(text: string): Line[] | null {
  const list = json(text);
  if (!Array.isArray(list)) return null;
  const lines: Line[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.branch !== 'string' || !BRANCH.test(item.branch)) continue;
    const end = typeof item.security_support_end === 'string' ? END.exec(item.security_support_end) : null;
    lines.push({ line: item.branch, end: end ? end[0] : null });
  }
  return lines.length ? lines : null;
}

function parseMajor(major: string): (text: string) => MajorPart | null {
  return (text) => {
    const table = json(text);
    if (!isRecord(table) || 'error' in table) return null;
    const security: Entry[] = [];
    const top = new Map<string, Entry>();
    for (const [version, item] of Object.entries(table)) {
      const found = VERSION.exec(version);
      if (!found || found[1] !== major) continue;
      const date = isRecord(item) ? parseDate(item.date) : null;
      if (!isRecord(item) || date === null || !Array.isArray(item.tags)) return null;
      const entry = { version, date, announcement: Boolean(item.announcement) };
      if (item.tags.includes('security')) security.push(entry);
      const line = `${found[1]}.${found[2]}`;
      const current = top.get(line);
      if (!current || newer(version, current.version)) top.set(line, entry);
    }
    return top.size ? { major, security, latest: [...top.values()] } : null;
  };
}

/** The majors that have a branch whose support has not ended or ended within a year. */
function followUps(first: unknown, startedAt: number): SourceStep[] {
  const majors = new Set<string>();
  for (const { line, end } of first as Line[]) {
    if (end === null || Date.parse(end) >= startedAt - RECENT_MS) majors.add((BRANCH.exec(line) as RegExpExecArray)[1] as string);
  }
  return [...majors]
    .sort((a, b) => Number(b) - Number(a))
    .slice(0, MAX_MAJORS)
    .map((major) => ({
      name: `releases-${major}`,
      url: `https://www.php.net/releases/?json&version=${major}&max=-1`,
      parse: parseMajor(major),
    }));
}

const release = ({ version, date, announcement }: Entry, security: boolean): Release => ({
  version,
  line: version.split('.').slice(0, 2).join('.'),
  date,
  security,
  fixVersions: security ? [version] : [],
  announcement: announcement ? `https://www.php.net/releases/${version.replaceAll('.', '_')}.php` : null,
  cves: [],
  severity: null,
  notice: null,
});

export const phpSource: ReleaseSource = {
  language: 'php',
  steps: [{ name: 'branches', url: BRANCHES_URL, parse: parseBranches }],
  followUps,
  combine([first, ...rest]) {
    const lines = first as Line[];
    const majors = new Set(lines.map(({ line }) => (BRANCH.exec(line) as RegExpExecArray)[1]));
    if ((rest as MajorPart[]).some(({ major }) => !majors.has(major))) return null;
    const releases: Release[] = [];
    for (const { security, latest } of rest as MajorPart[]) {
      for (const entry of security) releases.push(release(entry, true));
      const seen = new Set(security.map(({ version }) => version));
      for (const entry of latest) if (!seen.has(entry.version)) releases.push(release(entry, false));
    }
    return { releases, lines, advisories: [] };
  },
};
