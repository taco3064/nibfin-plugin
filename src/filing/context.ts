/*
 * The filing context: what filing reads from GitHub before it writes, what it records of its own
 * writes, and how it is saved as plain JSON and loaded again.
 */

import type { FilingClient } from './client.ts';
import {
  commentsPath,
  issuesPath,
  labelNames,
  readIssue,
  REQUEST_LABEL,
  runText,
  sinceQuery,
  type Carried,
  type Carry,
  type Comment,
  type FilingContext,
  type RequestIssue,
  type RunIssue,
  type RunIssueTexts,
  type SharedReads,
  type Subject,
  type Target,
  type Write,
} from './types.ts';

export async function openRequests(gh: FilingClient, repository: string): Promise<Map<string, RequestIssue>> {
  const list = await gh.list<RequestIssue>(`${issuesPath(repository)}?state=open&labels=${REQUEST_LABEL}`);
  const open = new Map<string, RequestIssue>();
  for (const issue of list) {
    if (issue.pull_request) continue;
    const seen = open.get(issue.title);
    if (!seen || issue.number < seen.number) open.set(issue.title, issue);
  }
  return open;
}

/** The platforms whose leg marker, as one of `subjects` gives it, is in one of `texts`. */
export function legsMarked(texts: readonly string[], subjects: readonly Subject[]): Set<string> {
  const out = new Set<string>();
  for (const { legs } of subjects) {
    for (const platform of legs?.platforms ?? []) {
      const marker = legs?.markers[platform] as string;
      if (texts.some((t) => t.includes(marker))) out.add(platform);
    }
  }
  return out;
}

/**
 * The Issues updated since the run started (pull requests skipped) with one of `wanted` as title
 * whose body, or a comment since the run started, carries the run marker.
 */
async function runIssueTexts({ gh, repository, run }: Target, wanted: ReadonlySet<string>): Promise<RunIssueTexts[]> {
  const out: RunIssueTexts[] = [];
  for (const issue of await gh.list<RequestIssue>(`${issuesPath(repository)}?state=all&${sinceQuery(run)}`)) {
    if (issue.pull_request || !wanted.has(issue.title)) continue;
    const comments = await gh.list<Comment>(`${commentsPath(repository, issue.number)}?${sinceQuery(run)}`);
    const texts = [issue.body ?? '', ...comments.map((c) => c.body ?? '')].filter((t) => runText(t, run.marker));
    if (texts.length) out.push({ issue, texts });
  }
  return out;
}

/** The run's Issues for the titles of `subjects`, with the legs of those subjects marked on them. */
function runIssuesOf(issues: readonly RunIssueTexts[], subjects: readonly Subject[]): Map<string, RunIssue[]> {
  const out = new Map<string, RunIssue[]>();
  const wanted = new Set(subjects.map((s) => s.title));
  for (const { issue, texts } of issues) {
    if (!wanted.has(issue.title)) continue;
    const legs = legsMarked(texts, subjects.filter((s) => s.title === issue.title));
    out.set(issue.title, [...(out.get(issue.title) ?? []), { issue, legs }]);
  }
  return out;
}

/**
 * This run's Issues with the title of one of `subjects`: every Issue updated since the run started
 * (pull requests skipped) whose body, or a comment since the run started, carries the run marker.
 */
export async function runIssues(target: Target, subjects: readonly Subject[]): Promise<Map<string, RunIssue[]>> {
  if (!subjects.length) return new Map();
  return runIssuesOf(await runIssueTexts(target, new Set(subjects.map((s) => s.title))), subjects);
}

/** Reads what the filing of the whole run shares: the open requests and the run's Issues for `titles`. */
export async function readShared(target: Target, titles: readonly string[]): Promise<SharedReads> {
  const wanted = new Set(titles);
  const open = await openRequests(target.gh, target.repository);
  return {
    titles: [...wanted],
    open: [...open.values()].filter((issue) => wanted.has(issue.title)),
    issues: await runIssueTexts(target, wanted),
  };
}

/**
 * Whether filing may comment on an Issue of `repository`. The filing repository was checked when
 * the run was taken up. Without a setter, as in a job stored by an earlier version of Plus, which
 * could file without a saved setting, any repository the token reaches may be written. Otherwise it
 * must be a repository of the same account, which an installation is bound to, that the token can
 * read and the setter is still admin of: GitHub sends no event for a lost permission. A check that
 * fails counts as no.
 */
export function mayWrite(ctx: FilingContext, repository: string): Promise<boolean> {
  const name = repository.toLowerCase();
  const home = ctx.repository.toLowerCase();
  const { setter } = ctx;
  if (!setter || name === home) return Promise.resolve(true);
  if (name.split('/')[0] !== home.split('/')[0]) return Promise.resolve(false);
  ctx.writable ??= new Map();
  let answer = ctx.writable.get(name);
  if (!answer) {
    answer = (async () => {
      try {
        await ctx.gh.rest('GET', `/repos/${repository}`);
        const path = `/repos/${repository}/collaborators/${encodeURIComponent(setter.login)}/permission`;
        const { data } = await ctx.gh.rest<{ permission?: unknown; user?: { id?: unknown } | null } | null>('GET', path);
        return data?.permission === 'admin' && data.user?.id === setter.id;
      } catch {
        return false;
      }
    })();
    ctx.writable.set(name, answer);
  }
  return answer;
}

export function remember(known: FilingContext['known'], title: string, number: number): void {
  known.set(title, (known.get(title) ?? new Set<number>()).add(number));
}

export function wrote(ctx: FilingContext, write: Omit<Write, 'marker'>): void {
  ctx.carry?.records.push({ marker: ctx.run.marker, ...write });
}

/**
 * Adds to `ctx` what earlier filings wrote for the titles of `subjects`, giving the view that
 * up-to-date list reads would give. Each Issue of the target repository is read again on its own,
 * so one closed meanwhile is seen as closed.
 */
async function seed(ctx: FilingContext, subjects: readonly Subject[], carry: Carry): Promise<void> {
  const titles = new Set(subjects.map((s) => s.title));
  const records = carry.records.filter((r) => r.marker === ctx.run.marker && titles.has(r.title));
  const carried: Carried = { commented: new Set(), created: new Map(), covers: records.filter((r) => r.cover) };
  const own = new Map<number, Write[]>();
  for (const record of records) {
    if (!record.cover) own.set(record.number, [...(own.get(record.number) ?? []), record]);
  }
  const reread: { title: string; issue: RequestIssue }[] = [];
  for (const [number, writes] of [...own].sort(([a], [b]) => a - b)) {
    const { title } = writes[0] as Write;
    const issue = await readIssue(ctx, number);
    reread.push({ title, issue });
    const listed = ctx.runIssues.get(title) ?? [];
    const seen = listed.find((r) => r.issue.number === number);
    const legs = new Set([...(seen?.legs ?? []), ...writes.flatMap((w) => w.legs)]);
    // Highest number first, the order GitHub lists Issues in.
    const merged = [...listed.filter((r) => r !== seen), { issue, legs }];
    ctx.runIssues.set(title, merged.sort((a, b) => b.issue.number - a.issue.number));
    remember(ctx.known, title, number);
    if (writes.some((w) => !w.created)) carried.commented.add(number);
    if (writes.some((w) => w.created)) carried.created.set(title, [...(carried.created.get(title) ?? []), issue]);
  }
  // Closed ones leave the open requests first, so that an open one can take their place.
  for (const { title, issue } of reread) {
    if (issue.state !== 'open' && ctx.open.get(title)?.number === issue.number) ctx.open.delete(title);
  }
  for (const { title, issue } of reread) {
    if (issue.state === 'open' && labelNames(issue).includes(REQUEST_LABEL) && !ctx.open.has(title)) {
      ctx.open.set(title, issue);
    }
  }
  ctx.carried = carried;
}

/**
 * Reads what filing needs once: the open requests, and this run's Issues with the title of one of
 * `subjects` in every state (see `runIssues`). With a `carry`, what earlier filings recorded in it
 * counts too (see `seed`), and this filing records its writes there. With `shared`, the lists come
 * from that snapshot, read earlier for the whole run, instead of being listed again.
 */
export async function filingContext(
  target: Target,
  subjects: readonly Subject[],
  carry?: Carry,
  shared?: SharedReads,
): Promise<FilingContext> {
  const open = shared ? new Map(shared.open.map((issue) => [issue.title, issue])) : await openRequests(target.gh, target.repository);
  const own = shared ? runIssuesOf(shared.issues, subjects) : await runIssues(target, subjects);
  const known: FilingContext['known'] = new Map();
  for (const { title } of subjects) {
    const request = open.get(title);
    if (request) remember(known, title, request.number);
    for (const { issue } of own.get(title) ?? []) remember(known, title, issue.number);
  }
  const ctx: FilingContext = { ...target, open, runIssues: own, known, carry };
  if (shared) {
    ctx.keep = new Set(shared.titles);
    if (shared.earlier) {
      const map = new Map(shared.earlier);
      ctx.requests = Promise.resolve(map);
      ctx.settled = { ok: true, map };
    }
  }
  if (carry) await seed(ctx, subjects, carry);
  return ctx;
}

/** A `FilingContext` as plain JSON, without the client, the carry and the pending read. */
export interface SavedContext {
  open: [string, RequestIssue][];
  runIssues: [string, { issue: RequestIssue; legs: string[] }[]][];
  known: [string, number[]][];
  carried?: { commented: number[]; created: [string, RequestIssue[]][]; covers: Write[] };
  keep?: string[];
  requests?: { ok: true; map: [string, RequestIssue[]][] } | { failed: string };
}

/** The part of `ctx` that later subjects of the same filing depend on, as plain JSON. */
export function saveContext(ctx: FilingContext): SavedContext {
  const { carried, settled, keep } = ctx;
  return {
    open: [...ctx.open],
    runIssues: [...ctx.runIssues].map(([title, list]) => [title, list.map((r) => ({ issue: r.issue, legs: [...r.legs] }))]),
    known: [...ctx.known].map(([title, numbers]) => [title, [...numbers]]),
    ...(carried
      ? { carried: { commented: [...carried.commented], created: [...carried.created], covers: carried.covers } }
      : {}),
    ...(keep ? { keep: [...keep] } : {}),
    ...(settled ? { requests: 'ok' in settled ? { ok: true as const, map: [...settled.map] } : settled } : {}),
  };
}

/** The context `saveContext` saved, for `target`, writing to `carry`. */
export function loadContext(saved: SavedContext, target: Target, carry?: Carry): FilingContext {
  const ctx: FilingContext = {
    ...target,
    open: new Map(saved.open),
    runIssues: new Map(saved.runIssues.map(([title, list]) => [title, list.map((r) => ({ issue: r.issue, legs: new Set(r.legs) }))])),
    known: new Map(saved.known.map(([title, numbers]) => [title, new Set(numbers)])),
    carry,
  };
  const { carried, keep, requests } = saved;
  if (carried) ctx.carried = { commented: new Set(carried.commented), created: new Map(carried.created), covers: carried.covers };
  if (keep) ctx.keep = new Set(keep);
  if (requests && 'ok' in requests) {
    const map = new Map(requests.map);
    ctx.requests = Promise.resolve(map);
    ctx.settled = { ok: true, map };
  } else if (requests) {
    // A read that failed stays failed for the rest of the filing, as the cached rejection does in one pass.
    ctx.requests = Promise.reject(new Error(requests.failed));
    ctx.requests.catch(() => {});
    ctx.settled = requests;
  }
  return ctx;
}
