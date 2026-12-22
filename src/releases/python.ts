/*
 * The Python (CPython) release source. The list of advisories, change detection, CVE ids and links
 * come from psf/advisory-database (OSV format): one unauthenticated GitHub tree read, whose blob shas
 * mark changes, then only the changed advisory files. Those OSV files carry commit ranges only, so
 * each advisory's version ranges and severity come from the PSF's own CVE record (the upstream the
 * OSV files are generated from), read in the same step. URLs and links are built from validated ids.
 */
import { changed, CVE_ID, distinct, isRecord, merge, parseJson, SEVERITIES, type IndexEntry, type Parsed } from './advisories.ts';
import type { Advisory, AdvisoryRange, Entry, ReleaseSource } from './source.ts';

const TREE_URL = 'https://api.github.com/repos/psf/advisory-database/git/trees/main?recursive=1';
const RAW = 'https://raw.githubusercontent.com/psf/advisory-database/main/advisories/python';
const PATH = /^advisories\/python\/(PSF-\d{4}-\d+)\.json$/;
const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^\d+(\.\d+){0,2}((a|b|rc)\d+)?$/;
const METRICS = ['cvssV4_0', 'cvssV3_1', 'cvssV3_0'];

function parseTree(text: string): IndexEntry[] | null {
  const tree = parseJson(text);
  if (!isRecord(tree) || tree.truncated === true || !Array.isArray(tree.tree)) return null;
  const index: IndexEntry[] = [];
  for (const item of tree.tree) {
    if (!isRecord(item) || item.type !== 'blob' || typeof item.path !== 'string' || typeof item.sha !== 'string') continue;
    const found = PATH.exec(item.path);
    if (found && SHA.test(item.sha)) index.push({ id: found[1] as string, revision: item.sha });
  }
  return index.length ? index : null;
}

function parseEntry(text: string, entry: Entry): Parsed | null {
  const osv = parseJson(text);
  if (!isRecord(osv) || osv.id !== entry.id) return null;
  if (osv.withdrawn !== undefined) return { advisory: null };
  const aliases = Array.isArray(osv.aliases) ? osv.aliases : [];
  return {
    advisory: {
      id: entry.id,
      revision: entry.revision,
      ranges: [],
      fixVersions: [],
      link: `https://github.com/psf/advisory-database/blob/main/advisories/python/${entry.id}.json`,
      cves: aliases.filter((alias): alias is string => typeof alias === 'string' && CVE_ID.test(alias)),
      severity: null,
      notice: null,
    },
  };
}

const readable = (value: unknown): value is string => typeof value === 'string' && VERSION.test(value);

/**
 * The end of one affected entry, as the CVE record format defines it: `lessThan` is an exclusive
 * limit (the fixed version), `lessThanOrEqual` an inclusive one, and an entry with neither names a
 * single version. A limit that cannot be read leaves both out, which reads as every later version.
 */
function end(item: Record<string, unknown>): Pick<AdvisoryRange, 'fixed' | 'last'> {
  if (readable(item.lessThan)) return { fixed: item.lessThan };
  if (readable(item.lessThanOrEqual)) return { fixed: null, last: item.lessThanOrEqual };
  if (item.lessThan === undefined && item.lessThanOrEqual === undefined) return { fixed: null, last: item.version as string };
  return { fixed: null };
}

/** The ranges and severity of a CVE record, added to the advisory; a 404 (null text) leaves it as it is. */
function parseRecord(text: string | null, part: unknown): Parsed | null {
  if (text === null) return part as Parsed;
  const record = parseJson(text);
  const cna = isRecord(record) && isRecord(record.containers) ? record.containers.cna : undefined;
  if (!isRecord(cna)) return null;
  const ranges: AdvisoryRange[] = [];
  for (const product of Array.isArray(cna.affected) ? cna.affected : []) {
    if (!isRecord(product) || typeof product.product !== 'string' || product.product.toLowerCase() !== 'cpython') continue;
    for (const item of Array.isArray(product.versions) ? product.versions : []) {
      if (!isRecord(item) || item.status !== 'affected' || typeof item.version !== 'string' || !VERSION.test(item.version)) continue;
      ranges.push({ component: 'cpython', introduced: item.version, ...end(item) });
    }
  }
  const metrics = Array.isArray(cna.metrics) ? cna.metrics : [];
  let severity: string | null = null;
  for (const key of METRICS) {
    for (const metric of metrics) {
      const level = isRecord(metric) && isRecord(metric[key]) ? (metric[key] as Record<string, unknown>).baseSeverity : undefined;
      const word = typeof level === 'string' ? level.toLowerCase() : '';
      if (!severity && SEVERITIES.includes(word)) severity = word;
    }
  }
  const advisory = (part as Parsed).advisory as Advisory;
  const fixVersions = distinct(ranges.flatMap(({ fixed }) => (fixed === null ? [] : [fixed])));
  return { advisory: { ...advisory, ranges, fixVersions, severity } };
}

export const pythonSource: ReleaseSource = {
  language: 'python',
  steps: [{ name: 'tree', url: TREE_URL, parse: parseTree }],
  entries: {
    plan: ([index], previous) =>
      changed(index as IndexEntry[], previous).map(({ id, revision }) => ({ id, revision, url: `${RAW}/${id}.json` })),
    parse: parseEntry,
    follow(part) {
      const cve = (part as Parsed).advisory?.cves[0];
      return cve ? { url: `https://cveawg.mitre.org/api/cve/${cve}`, parse: parseRecord } : null;
    },
  },
  combine([index, ...parsed], previous) {
    return { releases: [], lines: [], advisories: merge(index as IndexEntry[], parsed as Parsed[], previous) };
  },
};
