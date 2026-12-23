/*
 * The public sources that say which version line a project of each language should be on. Each one
 * is a fixed GET whose answer is parsed into a `TargetPart`: the lines that may be the target and
 * the end of support the source gives for the lines it names. They are read after the security
 * sources, apart from them, so that a failure here never touches the security data.
 */
import type { Language, Line } from './source.ts';

/** What one answer gives: the lines that may be the target, and the lines with their end of support (`YYYY-MM-DD`, `YYYY-MM` or null). */
export type TargetPart = { candidates: string[]; support: Line[] };

export type TargetSource = {
  language: Language;
  url: string;
  /** Parses an answer. `day` is the day the read started, `YYYY-MM-DD`; null when the answer is unusable. */
  parse(text: string, day: string): TargetPart | null;
  /** Set when the source gives no dates: a line it stops listing ended on the day the read first saw it missing. */
  absenceEnds?: true;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const PATCH = /^\d+\.\d+\.\d+$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isDate = (value: unknown): value is string => typeof value === 'string' && DATE.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
const isMonth = (value: unknown): value is string => typeof value === 'string' && MONTH.test(value) && Number(value.slice(5)) >= 1 && Number(value.slice(5)) <= 12;

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The part of `candidates` and `support` of the lines a parser kept, or null when none was usable. */
const part = (candidates: string[], support: Line[]): TargetPart | null => (support.length ? { candidates, support } : null);

/** A line counts as a candidate only when its latest release is a plain version of that line. */
const releaseOf = (line: string, latest: unknown): boolean => typeof latest === 'string' && PATCH.test(latest) && latest.startsWith(`${line}.`);

function parseNode(text: string, day: string): TargetPart | null {
  const schedule = json(text);
  if (!isObject(schedule)) return null;
  const candidates: string[] = [];
  const support: Line[] = [];
  for (const [key, entry] of Object.entries(schedule)) {
    if (!/^v(0\.\d+|[1-9]\d*)$/.test(key) || !isObject(entry)) continue;
    const line = key.slice(1);
    const end = isDate(entry.end) ? entry.end : null;
    support.push({ line, end });
    if (isDate(entry.start) && entry.start <= day && isDate(entry.lts) && entry.lts <= day && (end === null || end >= day)) candidates.push(line);
  }
  return part(candidates, support);
}

function parseDotnet(text: string): TargetPart | null {
  const index = json(text);
  const list = isObject(index) ? index['releases-index'] : null;
  if (!Array.isArray(list)) return null;
  const candidates: string[] = [];
  const support: Line[] = [];
  for (const entry of list) {
    if (!isObject(entry) || typeof entry['channel-version'] !== 'string' || !/^\d+\.\d+$/.test(entry['channel-version'])) continue;
    const line = entry['channel-version'];
    support.push({ line, end: isDate(entry['eol-date']) ? entry['eol-date'] : null });
    // Only an active line counts; any other phase, such as a preview, is never a target.
    if (entry['release-type'] === 'lts' && (entry['support-phase'] === 'active' || entry['support-phase'] === 'maintenance') && releaseOf(line, entry['latest-release'])) candidates.push(line);
  }
  return part(candidates, support);
}

function parsePhp(text: string): TargetPart | null {
  const branches = json(text);
  if (!Array.isArray(branches)) return null;
  const candidates: string[] = [];
  const support: Line[] = [];
  for (const entry of branches) {
    if (!isObject(entry) || typeof entry.branch !== 'string' || !/^\d+\.\d+$/.test(entry.branch)) continue;
    const date = typeof entry.security_support_end === 'string' ? entry.security_support_end.slice(0, 10) : null;
    support.push({ line: entry.branch, end: isDate(date) ? date : null });
    if ((entry.state === 'stable' || entry.state === 'security') && releaseOf(entry.branch, entry.latest)) candidates.push(entry.branch);
  }
  return part(candidates, support);
}

function parsePython(text: string, day: string): TargetPart | null {
  const cycle = json(text);
  if (!isObject(cycle)) return null;
  const candidates: string[] = [];
  const support: Line[] = [];
  for (const [line, entry] of Object.entries(cycle)) {
    if (!/^\d+\.\d+$/.test(line) || !isObject(entry)) continue;
    support.push({ line, end: isMonth(entry.end_of_life) ? entry.end_of_life : null });
    if ((entry.status === 'bugfix' || entry.status === 'security') && isDate(entry.first_release) && entry.first_release <= day) candidates.push(line);
  }
  return part(candidates, support);
}

function parseGo(text: string): TargetPart | null {
  const releases = json(text);
  if (!Array.isArray(releases)) return null;
  const lines = new Set<string>();
  for (const entry of releases) {
    const match = isObject(entry) && entry.stable === true && typeof entry.version === 'string' ? /^go(\d+)\.(\d+)(\.\d+)?$/.exec(entry.version) : null;
    if (match) lines.add(`${match[1]}.${match[2]}`);
  }
  return part([...lines], [...lines].map((line) => ({ line, end: null })));
}

function parseJava(text: string): TargetPart | null {
  const available = json(text);
  const lts = isObject(available) ? available.available_lts_releases : null;
  if (!Array.isArray(lts) || !lts.every((line) => Number.isInteger(line) && line > 0)) return null;
  const lines = lts.map(String);
  return part(lines, lines.map((line) => ({ line, end: null })));
}

/** The six target sources, in the order they are read. */
export const TARGETS: readonly TargetSource[] = [
  { language: 'node', url: 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json', parse: parseNode },
  { language: 'dotnet', url: 'https://raw.githubusercontent.com/dotnet/core/main/release-notes/releases-index.json', parse: parseDotnet },
  { language: 'php', url: 'https://www.php.net/releases/branches.php', parse: parsePhp },
  { language: 'python', url: 'https://peps.python.org/api/release-cycle.json', parse: parsePython },
  { language: 'go', url: 'https://go.dev/dl/?mode=json', parse: parseGo, absenceEnds: true },
  { language: 'java', url: 'https://api.adoptium.net/v3/info/available_releases', parse: parseJava },
];
