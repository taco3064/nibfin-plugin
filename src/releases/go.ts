/*
 * The Go release source: the Go vulnerability database at vuln.go.dev (OSV format), for the standard
 * library (`stdlib`) and the go command (`toolchain`) only. `index/modules.json` lists every
 * vulnerability with the time it was last modified; only the entries that are new or modified since
 * the last read are fetched. The source gives no severity. URLs and links are built from validated
 * ids, never copied from a source.
 */
import { changed, CVE_ID, distinct, isRecord, merge, parseJson, RFC3339, type IndexEntry, type Parsed } from './advisories.ts';
import type { AdvisoryRange, Entry, ReleaseSource } from './source.ts';

const INDEX_URL = 'https://vuln.go.dev/index/modules.json';
const ID = /^GO-\d{4}-\d{4,}$/;
const VERSION = /^(0|\d+(\.\d+){0,2}(-[0-9A-Za-z.]+)?)$/;
const COMPONENTS = ['stdlib', 'toolchain'];

function parseIndex(text: string): IndexEntry[] | null {
  const list = parseJson(text);
  if (!Array.isArray(list)) return null;
  const latest = new Map<string, string>();
  let found = false;
  for (const module of list) {
    if (!isRecord(module) || typeof module.path !== 'string' || !COMPONENTS.includes(module.path)) continue;
    found = true;
    if (!Array.isArray(module.vulns)) return null;
    for (const row of module.vulns) {
      if (!isRecord(row) || typeof row.id !== 'string' || !ID.test(row.id)) return null;
      if (typeof row.modified !== 'string' || !RFC3339.test(row.modified)) return null;
      const seen = latest.get(row.id);
      if (seen === undefined || Date.parse(row.modified) > Date.parse(seen)) latest.set(row.id, row.modified);
    }
  }
  return found ? [...latest].map(([id, revision]) => ({ id, revision })) : null;
}

/** Pairs each `introduced` event with the `fixed` event that follows it. */
function pair(component: string, events: unknown[]): AdvisoryRange[] | null {
  const ranges: AdvisoryRange[] = [];
  let open: string | null = null;
  for (const event of events) {
    if (!isRecord(event)) return null;
    const { introduced, fixed } = event;
    if (typeof introduced === 'string') {
      if (!VERSION.test(introduced)) return null;
      if (open !== null) ranges.push({ component, introduced: open, fixed: null });
      open = introduced;
    } else if (typeof fixed === 'string') {
      if (!VERSION.test(fixed)) return null;
      ranges.push({ component, introduced: open ?? '0', fixed });
      open = null;
    }
  }
  if (open !== null) ranges.push({ component, introduced: open, fixed: null });
  return ranges;
}

function parseEntry(text: string, entry: Entry): Parsed | null {
  const osv = parseJson(text);
  if (!isRecord(osv) || osv.id !== entry.id) return null;
  if (osv.withdrawn !== undefined) return { advisory: null };
  if (!Array.isArray(osv.affected)) return null;
  const ranges: AdvisoryRange[] = [];
  for (const item of osv.affected) {
    const name = isRecord(item) && isRecord(item.package) ? item.package.name : undefined;
    if (typeof name !== 'string' || !COMPONENTS.includes(name)) continue;
    for (const range of Array.isArray((item as Record<string, unknown>).ranges) ? (item as { ranges: unknown[] }).ranges : []) {
      if (!isRecord(range) || range.type !== 'SEMVER' || !Array.isArray(range.events)) continue;
      const paired = pair(name, range.events);
      if (!paired) return null;
      ranges.push(...paired);
    }
  }
  if (!ranges.length) return { advisory: null };
  const aliases = Array.isArray(osv.aliases) ? osv.aliases : [];
  return {
    advisory: {
      id: entry.id,
      revision: entry.revision,
      ranges,
      fixVersions: distinct(ranges.flatMap(({ fixed }) => (fixed === null ? [] : [fixed]))),
      link: `https://pkg.go.dev/vuln/${entry.id}`,
      cves: aliases.filter((alias): alias is string => typeof alias === 'string' && CVE_ID.test(alias)),
      severity: null,
      notice: null,
    },
  };
}

export const goSource: ReleaseSource = {
  language: 'go',
  steps: [{ name: 'index', url: INDEX_URL, parse: parseIndex }],
  entries: {
    plan: ([index], previous) =>
      changed(index as IndexEntry[], previous).map(({ id, revision }) => ({ id, revision, url: `https://vuln.go.dev/ID/${id}.json` })),
    parse: parseEntry,
  },
  combine([index, ...parsed], previous) {
    return { releases: [], lines: [], advisories: merge(index as IndexEntry[], parsed as Parsed[], previous) };
  },
};
