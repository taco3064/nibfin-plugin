/*
 * The Java release source. OpenJDK publishes its security advisories only as web pages: an index of
 * advisory dates and one page per advisory. The pages share one template, so a small strict parser
 * reads them and anything unexpected makes the step unusable (the previous data then stays). The page
 * names the newest affected update of each line and no fixed version, so a record keeps that bound
 * as `fixedAfter`. Only values that match strict patterns are kept, and request URLs and links are
 * built from validated dates, never copied from a page.
 */
import type { Line, Release, ReleaseSource, SourceStep } from './source.ts';

const INDEX_URL = 'https://openjdk.org/groups/vulnerability/advisories/';
/** How many of the newest advisories are read. */
const PAGES = 8;
const CVE = /^CVE-\d{4}-\d{4,}$/;
const SCORE = /^(\d{1,2}\.\d)(?: |$)/;
const TOKEN = /^(?:\d+(?:\.\d+)*|\d+u\d+)$/;
const BULLET = '\u2022';

/** What one advisory page gives: the newest affected update of each line and, per line, its CVEs and highest score. */
type Advisory = { affected: Record<string, string>; lines: Record<string, { cves: string[]; score: string }> };

const squash = (text: string): string => text.replace(/\s+/g, ' ');
const plain = (html: string): string => squash(html.replace(/&#8226;|&bull;/g, BULLET).replace(/<[^>]*>/g, ' ')).trim();

/** The advisory dates of the index, newest first, or null when fewer than `PAGES` are found. */
function parseIndex(text: string): string[] | null {
  const start = text.indexOf('<h2 id="advisories">');
  if (start < 0) return null;
  const rest = text.slice(start);
  const end = rest.indexOf('</ul>');
  const dates = new Set<string>();
  for (const found of (end < 0 ? rest : rest.slice(0, end)).matchAll(/href="(\d{4}-\d{2}-\d{2})"/g)) dates.add(found[1] as string);
  const newest = [...dates].sort().reverse().slice(0, PAGES);
  return newest.length === PAGES ? newest : null;
}

/** The line of a version token: `8` for `8u504`, and `25` for `25.0.5.0.3`. */
const lineOf = (token: string): string => token.split(/[.u]/)[0] as string;

function parseAffected(text: string): Record<string, string> | null {
  const found = /The affected versions are (.+?),? and earlier\./.exec(plain(text));
  if (!found) return null;
  const affected: Record<string, string> = {};
  for (const token of (found[1] as string).split(/, */)) {
    if (!TOKEN.test(token)) return null;
    // The newest token of a line comes first on the page; a repeat is kept as the first.
    affected[lineOf(token)] ??= token;
  }
  return affected;
}

function parseAdvisory(text: string): Advisory | null {
  const affected = parseAffected(text);
  const heading = text.indexOf('<h2 id="risk-matrix"');
  if (!affected || heading < 0) return null;
  const after = text.slice(heading);
  const open = after.indexOf('<table');
  const close = after.indexOf('</table>');
  if (open < 0 || close < open) return null;
  const rows = after.slice(open, close).split(/<tr[\s>]/).slice(1)
    .map((row) => [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((cell) => plain(cell[1] as string)));
  const header = rows.find((cells) => cells[0] === 'CVE ID');
  const columns = (header ?? []).flatMap((cell, at) => (at >= 3 && /^\d+$/.test(cell) ? [{ line: cell, at }] : []));
  if (!header || !columns.length) return null;
  const lines: Advisory['lines'] = {};
  for (const cells of rows) {
    if (!CVE.test(cells[0] ?? '')) continue;
    const score = SCORE.exec(cells[2] ?? '')?.[1];
    if (cells.length !== header.length || !score) return null;
    for (const { line, at } of columns) {
      if (!(cells[at] as string).includes(BULLET)) continue;
      if (!(line in affected)) return null;
      const entry = lines[line] ??= { cves: [], score };
      entry.cves.push(cells[0] as string);
      if (Number(score) > Number(entry.score)) entry.score = score;
    }
  }
  return { affected, lines };
}

const index: SourceStep = { name: 'index', url: INDEX_URL, parse: parseIndex };

export const javaSource: ReleaseSource = {
  language: 'java',
  steps: [index],
  /** One page per advisory date of the index, newest first; the URLs are built from validated dates. */
  followUps: (first) =>
    (first as string[]).map((date, at) => ({ name: `advisory-${at + 1}`, url: INDEX_URL + date, parse: parseAdvisory })),
  combine([dates, ...pages]) {
    const days = dates as string[];
    if (pages.length !== days.length) return null;
    const releases: Release[] = [];
    const seen = new Set<string>();
    (pages as Advisory[]).forEach(({ affected, lines }, at) => {
      const date = days[at] as string;
      for (const line of Object.keys(affected)) seen.add(line);
      for (const [line, { cves, score }] of Object.entries(lines)) {
        releases.push({
          version: `${date}:${line}`,
          line,
          date,
          security: true,
          fixVersions: [],
          fixedAfter: affected[line] as string,
          announcement: INDEX_URL + date,
          cves,
          severity: `CVSS ${score}`,
          notice: null,
        });
      }
    });
    const lines: Line[] = [...seen].map((line) => ({ line, end: null }));
    return { releases, lines, advisories: [] };
  },
};
