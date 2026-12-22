/*
 * The Node.js release source. `index.json` of nodejs.org lists every release with a `security` flag,
 * and `schedule.json` of the nodejs/Release repository gives the end-of-support date of each line.
 * Neither gives CVE ids or severity, so those stay empty. Only values that match strict patterns are
 * kept, and the announcement link is built from the version, never copied from a source.
 */
import type { Line, Release, ReleaseSource } from './source.ts';

const INDEX_URL = 'https://nodejs.org/dist/index.json';
const SCHEDULE_URL = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';
const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LINE_KEY = /^v(0\.\d+|[1-9]\d*)$/;

/** A stable release as kept between the two steps. */
type Entry = { version: string; line: string; date: string };
type IndexPart = { security: Entry[]; latest: Entry[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `24` for v24.1.0, and `0.12` for v0.12.18. */
function lineOf(major: string, minor: string): string {
  return major === '0' ? `0.${minor}` : major;
}

/** Whether the plain version `a` is newer than `b`. */
const newer = (a: string, b: string): boolean => a.localeCompare(b, 'en', { numeric: true }) > 0;

function parseIndex(text: string): IndexPart | null {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const security: Entry[] = [];
  const latest = new Map<string, Entry>();
  for (const item of list) {
    if (!isRecord(item) || typeof item.version !== 'string') continue;
    const found = VERSION.exec(item.version);
    // Pre-releases and anything else that is not a plain version are not recorded.
    if (!found) continue;
    const { version, date, security: flag } = item;
    if (typeof flag !== 'boolean' || typeof date !== 'string' || !DATE.test(date)) return null;
    const entry = { version: version.slice(1), line: lineOf(found[1] as string, found[2] as string), date };
    if (flag) security.push(entry);
    const top = latest.get(entry.line);
    if (!top || newer(entry.version, top.version)) latest.set(entry.line, entry);
  }
  return latest.size ? { security, latest: [...latest.values()] } : null;
}

function parseSchedule(text: string): Line[] | null {
  let table: unknown;
  try {
    table = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(table)) return null;
  const lines: Line[] = [];
  for (const [key, value] of Object.entries(table)) {
    const found = LINE_KEY.exec(key);
    if (!found) continue;
    const end = isRecord(value) && typeof value.end === 'string' && DATE.test(value.end) ? value.end : null;
    lines.push({ line: found[1] as string, end });
  }
  return lines.length ? lines : null;
}

const release = ({ version, line, date }: Entry, security: boolean): Release => ({
  version,
  line,
  date,
  security,
  fixVersions: security ? [version] : [],
  announcement: `https://nodejs.org/en/blog/release/v${version}`,
  cves: [],
  severity: null,
  notice: null,
});

export const nodeSource: ReleaseSource = {
  language: 'node',
  steps: [
    { name: 'index', url: INDEX_URL, parse: parseIndex },
    { name: 'schedule', url: SCHEDULE_URL, parse: parseSchedule },
  ],
  combine([index, schedule]) {
    const { security, latest } = index as IndexPart;
    const ends = new Map((schedule as Line[]).map(({ line, end }) => [line, end]));
    const releases = security.map((entry) => release(entry, true));
    const seen = new Set(security.map(({ version }) => version));
    for (const entry of latest) if (!seen.has(entry.version)) releases.push(release(entry, false));
    const lines = new Set([...ends.keys(), ...releases.map(({ line }) => line)]);
    return { releases, lines: [...lines].map((line) => ({ line, end: ends.get(line) ?? null })), advisories: [] };
  },
};
