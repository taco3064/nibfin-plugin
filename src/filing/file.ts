/*
 * The filing rules for `request` Issues (Proposal R8.20), ported from `src/gate/file.ts` of
 * taco3064/nibfin-e2e at commit 39f3cdde49963f1ac0fcad879abe02b66c21686f.
 */
import type { FilingClient } from './client.ts';

/** The label of the Issues filing creates and reuses. */
export const REQUEST_LABEL = 'request';
export const MAX_REASON = 4000;
export const MAX_BODY = 60000;

/** Caps untrusted text before it is fenced. */
export function cap(text: string, max = MAX_REASON): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated, ${text.length - max} more characters)` : text;
}

/** Puts untrusted text in a code fence longer than any backtick run inside it, so it renders only as text. */
export function fence(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}text\n${text}\n${f}`;
}

export interface RequestIssue {
  number: number;
  title: string;
  html_url: string;
  state: string;
  body?: string | null;
  labels?: (string | { name?: string })[];
  assignees?: { login?: string }[];
  pull_request?: unknown;
}

export interface Filed {
  title: string;
  decision: 'created' | 'commented' | 'already filed' | 'already commented' | 'failed';
  number?: number;
  url?: string;
  reason: string;
}

/** The run whose subjects are filed. */
export interface Run {
  /**
   * Hidden marker, a one-line HTML comment, put in every body and comment of this run so that a
   * redo of the same run recognizes its own writes.
   */
  marker: string;
  /** When the run started, bounding the reads of comments and of this run's Issues. */
  since: string;
}

/** The text of a leg-built request for one subset of its platforms. */
export interface LegText {
  platforms: string[];
  text: string;
}

export interface Legs {
  /** The platforms of the failure's occurrences. */
  platforms: string[];
  /** For each platform, the hidden marker that records that this run filed that leg. */
  markers: Record<string, string>;
  /** The text for every non-empty subset of the platforms, each in the order of `platforms`. */
  texts: LegText[];
}

export interface Subject {
  title: string;
  /** Body of a new request. */
  body: string;
  /** Comment on an open request with the same title; defaults to the body. */
  comment?: string;
  /** Labels a new request gets besides `request`; an Issue that is reused keeps its own. */
  labels?: string[];
  /**
   * For a failure built from per-platform results. Filing then writes only the legs this run has
   * not yet marked on an Issue with this title, in any state.
   */
  legs?: Legs;
}

/** One write filing made. */
export interface Write {
  /** The run marker it was written under. */
  marker: string;
  /** The title of the subject it was written for. */
  title: string;
  number: number;
  /** The repository of a covering Issue; absent for an Issue with the title in the target repository. */
  cover?: string;
  /** Whether the write created the Issue rather than commented on it. */
  created: boolean;
  /** The platforms whose leg markers the write carried; empty for a subject without legs. */
  legs: string[];
}

/**
 * The successful writes of earlier filings, kept in memory and handed to later ones so that they
 * count even while GitHub's issue and comment lists do not show them yet. Start with no records.
 */
export interface Carry {
  records: Write[];
}

/** What earlier filings of the carry wrote under this run's marker for the titles of the subjects. */
interface Carried {
  /** Issues of the target repository this run commented on. */
  commented: Set<number>;
  /** Issues this run created, as re-read, by title. */
  created: Map<string, RequestIssue[]>;
  /** Comments on covering Issues. */
  covers: Write[];
}

/** Where and for which run filing writes. */
export interface Target {
  gh: FilingClient;
  /** The `owner/repo` the requests are filed in. */
  repository: string;
  /** The login assigned to a new request. */
  assignee: string;
  run: Run;
}

/** Everything filing needs, read once per run. */
export interface FilingContext extends Target {
  /** Open `request` Issues by exact title, the lowest number first. */
  open: Map<string, RequestIssue>;
  /**
   * Issues of any state that this run already wrote to (its run marker in the body or in a comment
   * since the run started), by title, with the legs marked on them. Read only for the titles of
   * the subjects, so a request a leg filed and Scope then closed is not filed again.
   */
  runIssues: Map<string, RunIssue[]>;
  /**
   * By title, the numbers of the Issues seen or created under it. When a create is resent, an
   * Issue with one of these numbers is never taken to be the one the lost send created.
   */
  known: Map<string, Set<number>>;
  /**
   * `request` Issues of every state by exact title, the highest number first. Read once, and only
   * when a covering lookup needs it (see `coveringIssues`).
   */
  requests?: Promise<Map<string, RequestIssue[]>>;
  /** Where this filing records its successful writes for later ones. */
  carry?: Carry;
  /** What the carry held when this context was built; this filing's own writes are not in it. */
  carried?: Carried;
  /** When set, the earlier requests are kept only for these titles (the titles of the whole run). */
  keep?: ReadonlySet<string>;
  /** How the read of the earlier requests ended, once it has; `requests` is unset until it is read. */
  settled?: { ok: true; map: Map<string, RequestIssue[]> } | { failed: string };
}

export interface RunIssue {
  issue: RequestIssue;
  /** Platforms whose leg marker this run wrote on the Issue, in its body or a comment. */
  legs: Set<string>;
}

interface Comment {
  body?: string | null;
}

const issuesPath = (repo: string) => `/repos/${repo}/issues`;
const commentsPath = (repo: string, number: number) => `${issuesPath(repo)}/${number}/comments`;
const sinceQuery = (run: Run) => `since=${encodeURIComponent(run.since)}`;
const containsAll = (text: string | null | undefined, markers: readonly string[]) =>
  markers.every((m) => (text ?? '').includes(m));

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
function legsMarked(texts: readonly string[], subjects: readonly Subject[]): Set<string> {
  const out = new Set<string>();
  for (const { legs } of subjects) {
    for (const platform of legs?.platforms ?? []) {
      const marker = legs?.markers[platform] as string;
      if (texts.some((t) => t.includes(marker))) out.add(platform);
    }
  }
  return out;
}

/** An Issue of this run, with the texts (its body and comments since the run started) that carry the run marker. */
export interface RunIssueTexts {
  issue: RequestIssue;
  texts: string[];
}

/**
 * What the filing of a whole run reads once, so that its batches need not read it again. The
 * Issues here are the target repository's, as they were when the snapshot was read.
 */
export interface SharedReads {
  /** Every title the run files, in all its batches. */
  titles: string[];
  /** The lowest open `request` for each of those titles that has one. */
  open: RequestIssue[];
  /** This run's Issues with one of those titles, in the order GitHub lists them. */
  issues: RunIssueTexts[];
  /** The `request` Issues of every state for those titles, as `earlierRequests` reads them; set once a lookup read them. */
  earlier?: [string, RequestIssue[]][];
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
    const texts = [issue.body ?? '', ...comments.map((c) => c.body ?? '')].filter((t) => t.includes(run.marker));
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

function remember(known: FilingContext['known'], title: string, number: number): void {
  known.set(title, (known.get(title) ?? new Set<number>()).add(number));
}

function wrote(ctx: FilingContext, write: Omit<Write, 'marker'>): void {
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

const labelNames = (issue: RequestIssue) =>
  (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? '')));

export async function readIssue(ctx: FilingContext, number: number, repo = ctx.repository): Promise<RequestIssue> {
  return (await ctx.gh.rest<RequestIssue>('GET', `${issuesPath(repo)}/${number}`)).data;
}

/** What a read-back found wrong; empty when the Issue is the open, labelled, assigned request. */
export function readBackProblems(issue: RequestIssue, title: string, assignee: string): string[] {
  const problems: string[] = [];
  if (issue.title !== title) problems.push(`title is ${JSON.stringify(issue.title)}`);
  if (issue.state !== 'open') problems.push(`state is ${issue.state}`);
  if (!labelNames(issue).includes(REQUEST_LABEL)) problems.push(`label ${REQUEST_LABEL} is missing`);
  if (!(issue.assignees ?? []).some((a) => a.login === assignee)) problems.push(`${assignee} is not assigned`);
  return problems;
}

/**
 * Puts the run marker first, caps the text, then adds the leg markers of the platforms the text
 * covers (after the cap, so a long body never loses them).
 */
export function withMarker(run: Run, text: string, legMarkers: readonly string[] = []): string {
  const body = `${run.marker}\n${text}`;
  const capped = body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n\n… (truncated)` : body;
  return legMarkers.length ? `${capped}\n\n${legMarkers.join('\n')}` : capped;
}

const markersOf = (legs: Legs, platforms: readonly string[]) => platforms.map((p) => legs.markers[p] as string);

/** The text for exactly `platforms`, in that order. */
function legText(legs: Legs, platforms: readonly string[]): string {
  const found = legs.texts.find(
    (t) => t.platforms.length === platforms.length && t.platforms.every((p, i) => p === platforms[i]),
  );
  if (!found) throw new Error(`no leg text for ${platforms.join(', ')}`);
  return found.text;
}

/**
 * Posts a comment of this run. Callers post only after a read found no comment of this run with
 * these markers, so when the send is retried such a comment is the one an earlier attempt created.
 */
async function postComment(
  ctx: FilingContext,
  repo: string,
  number: number,
  text: string,
  legMarkers: readonly string[] = [],
): Promise<void> {
  const path = commentsPath(repo, number);
  await ctx.gh.rest('POST', path, { body: withMarker(ctx.run, text, legMarkers) }, async () => {
    const comments = await ctx.gh.list<Comment>(`${path}?${sinceQuery(ctx.run)}`);
    return comments.find((c) => containsAll(c.body, [ctx.run.marker, ...legMarkers]));
  });
}

/**
 * Comments on the open request unless this run already did; returns the re-read Issue.
 * Comment reads are bounded by the run's start.
 */
export async function commentOnce(
  ctx: FilingContext,
  issue: RequestIssue,
  comment: string,
): Promise<{ decision: 'commented' | 'already commented'; issue: RequestIssue }> {
  const comments = await ctx.gh.list<Comment>(`${commentsPath(ctx.repository, issue.number)}?${sinceQuery(ctx.run)}`);
  let decision: 'commented' | 'already commented' = 'already commented';
  if (!comments.some((c) => (c.body ?? '').includes(ctx.run.marker))) {
    await postComment(ctx, ctx.repository, issue.number, comment);
    wrote(ctx, { title: issue.title, number: issue.number, created: false, legs: [] });
    decision = 'commented';
  }
  return { decision, issue: await readIssue(ctx, issue.number) };
}

/**
 * The Issue an earlier attempt of a create made, if it did: one updated since the run started, not
 * known under this title before, with the title and every marker the create writes. The label is
 * not required, since GitHub may drop it silently.
 */
async function createdBySend(
  ctx: FilingContext,
  title: string,
  markers: readonly string[],
): Promise<RequestIssue | undefined> {
  const list = await ctx.gh.list<RequestIssue>(`${issuesPath(ctx.repository)}?state=all&${sinceQuery(ctx.run)}`);
  return list.find(
    (i) => !i.pull_request && !ctx.known.get(title)?.has(i.number) && i.title === title && containsAll(i.body, markers),
  );
}

async function create(
  ctx: FilingContext,
  subject: Subject,
  text: string,
  legMarkers: readonly string[] = [],
): Promise<RequestIssue> {
  const { title, labels = [] } = subject;
  const { data } = await ctx.gh.rest<RequestIssue>(
    'POST',
    issuesPath(ctx.repository),
    {
      title,
      body: withMarker(ctx.run, text, legMarkers),
      labels: [REQUEST_LABEL, ...labels],
      assignees: [ctx.assignee],
    },
    () => createdBySend(ctx, title, [ctx.run.marker, ...legMarkers]),
  );
  remember(ctx.known, title, data.number);
  wrote(ctx, { title, number: data.number, created: true, legs: [...legsMarked(legMarkers, [subject])] });
  const issue = await readIssue(ctx, data.number);
  ctx.open.set(title, issue);
  return issue;
}

function result(
  issue: RequestIssue,
  subject: Subject,
  assignee: string,
  decision: Filed['decision'],
  reason: string,
): Filed {
  const problems = readBackProblems(issue, subject.title, assignee);
  // Only a request this call created is expected to carry the subject's extra labels.
  const extra = decision === 'created' ? (subject.labels ?? []) : [];
  problems.push(...extra.filter((l) => !labelNames(issue).includes(l)).map((l) => `label ${l} is missing`));
  if (problems.length) {
    return {
      title: subject.title,
      decision: 'failed',
      number: issue.number,
      url: issue.html_url,
      reason: `read-back after "${decision}": ${problems.join('; ')}`,
    };
  }
  return { title: subject.title, decision, number: issue.number, url: issue.html_url, reason };
}

/**
 * "Already filed" for an Issue this run wrote to: read back when it is open, reported as closed
 * (without the open-state check) when Scope closed it meanwhile.
 */
async function alreadyFiled(ctx: FilingContext, subject: Subject, number: number, what: string): Promise<Filed> {
  const issue = await readIssue(ctx, number);
  if (issue.state !== 'open') {
    return {
      title: subject.title,
      decision: 'already filed',
      number,
      url: issue.html_url,
      reason: `this run filed ${what} on #${number}, which is closed`,
    };
  }
  return result(issue, subject, ctx.assignee, 'already filed', `this run filed ${what} on #${number}`);
}

/** The title prefix of the requests a covering Issue may stand in for (Proposal R8.20). */
export const SCENARIO_FAILED = 'Scenario failed: ';
/** The labels that make an open Issue on an Origin chain a covering Issue. */
export const COVER_LABELS: readonly string[] = ['scope', REQUEST_LABEL];
/** How many `Origin:` links a covering lookup follows from an earlier request. */
export const MAX_ORIGIN_HOPS = 4;
/** How many timelines one covering lookup reads at most. */
export const MAX_TIMELINE_READS = 40;

const FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ownerOf = (repo: string) => (repo.split('/')[0] as string).toLowerCase();
/** One `Origin:` line of an Issue body, trimmed; the group is the Issue it names. */
export const ORIGIN_LINE = /^Origin: (https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+)$/;

/**
 * The first paragraph of a covering comment: which earlier request the Origin chain leads from and
 * which title the comment stands in for (Proposal R8.20). nibfin-e2e's failure history reads it
 * back, so the wording must stay as it is.
 */
export function coverIntro(rootUrl: string, chain: readonly string[], title: string): string {
  return (
    `The earlier request ${rootUrl} leads here through Origin lines (${chain.join(' → ')}); `
    + `the gate comments here instead of filing \`${title}\` again (Proposal R8.20).\n\n`
  );
}

const issueUrl = (repo: string, number: number) => `https://github.com/${repo}/issues/${number}`.toLowerCase();
const issueRef = (repo: string, number: number) => `${repo}#${number}`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface TimelineEvent {
  event?: string;
  source?: {
    type?: string;
    issue?: RequestIssue & { repository?: { full_name?: string; private?: boolean; owner?: { login?: string } } };
  };
}

/** An open `scope` or `request` Issue whose Origin chain leads to an earlier request. */
interface Cover {
  repo: string;
  issue: RequestIssue;
  /** The earlier request with the subject's title the chain started from. */
  root: RequestIssue;
  /** Every Issue on the chain, from the earlier request to this one. */
  chain: string[];
}

type CoverLookup = { covers: Cover[]; bounded?: string } | { unreadable: string };

/** `request` Issues of every state by title, read on first use and kept on the context. */
function earlierRequests(ctx: FilingContext): Promise<Map<string, RequestIssue[]>> {
  ctx.requests ??= (async () => {
    try {
      const list = await ctx.gh.list<RequestIssue>(`${issuesPath(ctx.repository)}?state=all&labels=${REQUEST_LABEL}`);
      const out = new Map<string, RequestIssue[]>();
      for (const issue of list) {
        if (issue.pull_request || (ctx.keep && !ctx.keep.has(issue.title))) continue;
        out.set(issue.title, [...(out.get(issue.title) ?? []), issue]);
      }
      for (const issues of out.values()) issues.sort((a, b) => b.number - a.number);
      ctx.settled = { ok: true, map: out };
      return out;
    } catch (error) {
      ctx.settled = { failed: errorText(error) };
      throw error;
    }
  })();
  return ctx.requests;
}

/**
 * The Issue a cross-reference event points at, when that Issue names `parent` on an `Origin:`
 * line of its own and lies in a public repository of `owner` (lower case). Issue bodies are
 * untrusted: the Origin URL is only compared, and the repository name is validated before it
 * becomes part of a request path.
 */
function originChild(
  event: TimelineEvent,
  parent: string,
  owner: string,
): { repo: string; issue: RequestIssue } | undefined {
  const issue = event.source?.issue;
  if (event.event !== 'cross-referenced' || event.source?.type !== 'issue' || !issue || issue.pull_request) return;
  const repository = issue.repository;
  const repo = repository?.full_name ?? '';
  if (repository?.private !== false || (repository.owner?.login ?? '').toLowerCase() !== owner) return;
  if (!FULL_NAME.test(repo) || !Number.isSafeInteger(issue.number) || issue.number <= 0) return;
  const named = (issue.body ?? '')
    .split('\n')
    .some((line) => ORIGIN_LINE.exec(line.trim())?.[1]?.toLowerCase() === parent);
  return named ? { repo, issue } : undefined;
}

/**
 * Open `scope` or `request` Issues whose `Origin:` lines lead, through as many Issues as the
 * bounds allow, to an earlier request of the target repository with exactly this title in any state
 * (Proposal R8.20). The walk reads each Issue's cross-reference timeline events, so it does not
 * depend on search. Closed Issues on a chain are walked through, since a closed duplicate can
 * lead to an open Issue. Any read error ends the lookup and names the Issue and the call.
 */
async function coveringIssues(ctx: FilingContext, title: string): Promise<CoverLookup> {
  let roots: RequestIssue[];
  try {
    const listed = (await earlierRequests(ctx)).get(title) ?? [];
    // A request an earlier filing created counts even if this list does not show it yet.
    const unlisted = (ctx.carried?.created.get(title) ?? []).filter((c) => !listed.some((l) => l.number === c.number));
    roots = [...listed, ...unlisted].sort((a, b) => b.number - a.number);
  } catch (error) {
    return { unreadable: `earlier requests: ${errorText(error)}` };
  }
  interface Node {
    repo: string;
    number: number;
    root: RequestIssue;
    chain: string[];
  }
  const queue: Node[] = roots.map((root) => ({
    repo: ctx.repository,
    number: root.number,
    root,
    chain: [issueRef(ctx.repository, root.number)],
  }));
  const visited = new Set(queue.map((n) => issueUrl(n.repo, n.number)));
  const covers: Cover[] = [];
  let bounded: string | undefined;
  let reads = 0;
  for (let node = queue.shift(); node; node = queue.shift()) {
    if (node.chain.length > MAX_ORIGIN_HOPS) {
      bounded ??= `Origin chains were not followed past ${MAX_ORIGIN_HOPS} links`;
      continue;
    }
    if (reads >= MAX_TIMELINE_READS) {
      bounded = `the lookup stopped after ${MAX_TIMELINE_READS} timeline reads`;
      break;
    }
    reads++;
    let events: TimelineEvent[];
    try {
      events = await ctx.gh.list<TimelineEvent>(`/repos/${node.repo}/issues/${node.number}/timeline`);
    } catch (error) {
      return { unreadable: `${issueRef(node.repo, node.number)}: ${errorText(error)}` };
    }
    const parent = issueUrl(node.repo, node.number);
    for (const event of events) {
      const child = originChild(event, parent, ownerOf(ctx.repository));
      if (!child) continue;
      const url = issueUrl(child.repo, child.issue.number);
      if (visited.has(url)) continue;
      visited.add(url);
      const next = {
        repo: child.repo,
        number: child.issue.number,
        root: node.root,
        chain: [...node.chain, issueRef(child.repo, child.issue.number)],
      };
      if (child.issue.state === 'open' && labelNames(child.issue).some((l) => COVER_LABELS.includes(l))) {
        covers.push({ repo: child.repo, issue: child.issue, root: node.root, chain: next.chain });
      }
      queue.push(next);
    }
  }
  const rank = (c: Cover) => (c.repo.toLowerCase() === ctx.repository.toLowerCase() ? 0 : 1);
  covers.sort(
    (a, b) =>
      rank(a) - rank(b)
      || a.repo.toLowerCase().localeCompare(b.repo.toLowerCase())
      || a.issue.number - b.issue.number,
  );
  return { covers, ...(bounded ? { bounded } : {}) };
}

const coverName = (cover: Cover, issue = cover.issue) => {
  const labels = labelNames(issue).filter((l) => COVER_LABELS.includes(l));
  return `${issueRef(cover.repo, issue.number)} (${labels.join(', ')})`;
};

const chainText = (cover: Cover) =>
  `whose Origin chain (${cover.chain.join(' → ')}) leads to the earlier request #${cover.root.number}`;

/** What a covering Issue's read-back found wrong; empty when it is still an open `scope` or `request` Issue. */
function coverProblems(issue: RequestIssue): string[] {
  const problems: string[] = [];
  if (issue.state !== 'open') problems.push(`state is ${issue.state}`);
  if (!labelNames(issue).some((l) => COVER_LABELS.includes(l))) problems.push(`label scope or request is missing`);
  return problems;
}

/** This run's comments on a covering Issue since the run started, and the legs of `subject` they mark. */
async function coverLegsMarked(
  ctx: FilingContext,
  subject: Subject,
  cover: Cover,
): Promise<{ legs: Set<string>; ours: string[] }> {
  const comments = await ctx.gh.list<Comment>(`${commentsPath(cover.repo, cover.issue.number)}?${sinceQuery(ctx.run)}`);
  const ours = comments.map((c) => c.body ?? '').filter((t) => t.includes(ctx.run.marker));
  return { ours, legs: legsMarked(ours, [subject]) };
}

/** The legs earlier filings commented on a covering Issue for a title. */
function carriedCoverLegs(ctx: FilingContext, title: string, cover: Cover): string[] {
  return (ctx.carried?.covers ?? [])
    .filter((w) => w.title === title && w.cover === cover.repo && w.number === cover.issue.number)
    .flatMap((w) => w.legs);
}

/**
 * Comments the legs of `missing` that no covering Issue carries yet on the first covering
 * Issue, then reads it back. Returns the decision, or the legs to file as a new request and why:
 * when a read or the comment write fails, or the Issue was closed meanwhile, so that no failure
 * is dropped.
 */
async function coverLegs(
  ctx: FilingContext,
  subject: Subject,
  legs: Legs,
  missing: readonly string[],
  covers: Cover[],
  before: string,
): Promise<{ filed: Filed } | { file: string[]; why: string }> {
  const marked: { cover: Cover; legs: Set<string> }[] = [];
  for (const cover of covers) {
    try {
      const { legs: listed } = await coverLegsMarked(ctx, subject, cover);
      marked.push({ cover, legs: new Set([...listed, ...carriedCoverLegs(ctx, subject.title, cover)]) });
    } catch (error) {
      return {
        file: [...missing],
        why: `the comments of covering ${issueRef(cover.repo, cover.issue.number)} could not be read (${errorText(error)}); `,
      };
    }
  }
  const stillMissing = missing.filter((p) => !marked.some((m) => m.legs.has(p)));
  const failed = (cover: Cover, issue: RequestIssue, decision: string, problems: string[]): Filed => ({
    title: subject.title,
    decision: 'failed',
    number: issue.number,
    url: issue.html_url,
    reason: `read-back of covering ${issueRef(cover.repo, issue.number)} after "${decision}": ${problems.join('; ')}`,
  });

  if (!stillMissing.length) {
    const { cover } = marked.find((m) => missing.some((p) => m.legs.has(p))) as (typeof marked)[number];
    const issue = await readIssue(ctx, cover.issue.number, cover.repo);
    const problems = coverProblems(issue).filter((p) => !p.startsWith('state is'));
    if (problems.length) return { filed: failed(cover, issue, 'already commented', problems) };
    const closed = issue.state === 'open' ? '' : `, which is closed`;
    return {
      filed: {
        title: subject.title,
        decision: 'already commented',
        number: issue.number,
        url: issue.html_url,
        reason: `${before}this run commented ${missing.join(', ')} on ${coverName(cover, issue)}${closed}, ${chainText(cover)}`,
      },
    };
  }

  const cover = covers[0] as Cover;
  const text = coverIntro(cover.root.html_url, cover.chain, subject.title) + legText(legs, stillMissing);
  try {
    await postComment(ctx, cover.repo, cover.issue.number, text, markersOf(legs, stillMissing));
    wrote(ctx, { title: subject.title, number: cover.issue.number, cover: cover.repo, created: false, legs: stillMissing });
  } catch (error) {
    return {
      file: stillMissing,
      why: `commenting on covering ${coverName(cover)} failed (${errorText(error)}); `,
    };
  }
  const issue = await readIssue(ctx, cover.issue.number, cover.repo);
  const problems = coverProblems(issue);
  if (issue.state !== 'open') {
    return { file: stillMissing, why: `covering ${issueRef(cover.repo, issue.number)} was closed while this run commented; ` };
  }
  const written = await coverLegsMarked(ctx, subject, cover);
  const absent = stillMissing.filter((p) => !written.legs.has(p));
  if (!written.ours.length) problems.push('no comment carries the run marker');
  if (absent.length) problems.push(`no comment carries the leg marker of ${absent.join(', ')}`);
  if (problems.length) return { filed: failed(cover, issue, 'commented', problems) };
  return {
    filed: {
      title: subject.title,
      decision: 'commented',
      number: issue.number,
      url: issue.html_url,
      reason: `${before}commented on ${coverName(cover, issue)}, ${chainText(cover)}, for ${stillMissing.join(', ')}`,
    },
  };
}

/**
 * Where `fileLegs` would file a new request: for a `Scenario failed` subject, first looks for a
 * covering Issue and comments there instead (Proposal R8.20). Without one, or when the lookup or
 * the comment cannot be completed, files the request as before and says why in the reason.
 */
async function fileOrCover(
  ctx: FilingContext,
  subject: Subject,
  legs: Legs,
  missing: readonly string[],
  before: string,
): Promise<Filed> {
  let file = [...missing];
  let why = '';
  if (subject.title.startsWith(SCENARIO_FAILED)) {
    const lookup = await coveringIssues(ctx, subject.title);
    if ('unreadable' in lookup) {
      why = `the Origin chain could not be read (${lookup.unreadable}); `;
    } else {
      const bounded = lookup.bounded ? `${lookup.bounded}; ` : '';
      if (lookup.covers.length) {
        const done = await coverLegs(ctx, subject, legs, missing, lookup.covers, `${before}${bounded}`);
        if ('filed' in done) return done.filed;
        file = done.file;
        why = `${bounded}${done.why}`;
      } else {
        why = bounded;
      }
    }
  }
  const created = await create(ctx, subject, legText(legs, file), markersOf(legs, file));
  return result(created, subject, ctx.assignee, 'created', `${before}${why}filed ${file.join(', ')}`);
}

/** Files only the legs of `subject` that no Issue of this run with its title carries yet. */
async function fileLegs(ctx: FilingContext, subject: Subject, legs: Legs): Promise<Filed> {
  const own = ctx.runIssues.get(subject.title) ?? [];
  const marked = new Set(own.flatMap((r) => [...r.legs]));
  const missing = legs.platforms.filter((p) => !marked.has(p));
  if (!missing.length) {
    const target = own.find((r) => r.issue.state === 'open') ?? own[0];
    if (target) return alreadyFiled(ctx, subject, target.issue.number, `every leg (${legs.platforms.join(', ')})`);
  }
  const text = legText(legs, missing);
  const open = ctx.open.get(subject.title);
  if (open) {
    await postComment(ctx, ctx.repository, open.number, text, markersOf(legs, missing));
    wrote(ctx, { title: subject.title, number: open.number, created: false, legs: missing });
    const issue = await readIssue(ctx, open.number);
    if (issue.state === 'open')
      return result(
        issue,
        subject,
        ctx.assignee,
        'commented',
        `reused open request #${open.number} for ${missing.join(', ')}`,
      );
    ctx.open.delete(subject.title);
    return fileOrCover(ctx, subject, legs, missing, `#${open.number} was closed while this run commented; `);
  }
  const before = own.length ? `this run's #${own.map((r) => r.issue.number).join(', #')} is closed; ` : '';
  return fileOrCover(ctx, subject, legs, missing, `${before}no open request with this title; `);
}

/**
 * Files one subject: reuses the open `request` with the same title by commenting once per
 * run, otherwise creates it with the label and the assignee in one call, then
 * reads it back. Safe to redo: a re-run attempt of the same run recognizes its marker, and an
 * Issue this run already filed under the title stays the filing even after it was closed.
 * A subject with `legs` is filed per leg (see `fileLegs`).
 */
export async function fileSubject(ctx: FilingContext, subject: Subject): Promise<Filed> {
  try {
    if (subject.legs) return await fileLegs(ctx, subject, subject.legs);
    const open = ctx.open.get(subject.title);
    if (open && (open.body ?? '').includes(ctx.run.marker)) {
      return result(
        await readIssue(ctx, open.number),
        subject,
        ctx.assignee,
        'already filed',
        `this run filed #${open.number}`,
      );
    }
    const closed = (ctx.runIssues.get(subject.title) ?? []).find((r) => r.issue.state !== 'open');
    if (closed) return await alreadyFiled(ctx, subject, closed.issue.number, 'this subject');
    if (open) {
      // A comment an earlier filing made counts without a comment list, which may not show it yet.
      const done = ctx.carried?.commented.has(open.number)
        ? { decision: 'already commented' as const, issue: await readIssue(ctx, open.number) }
        : await commentOnce(ctx, open, subject.comment ?? subject.body);
      if (done.issue.state === 'open') {
        return result(done.issue, subject, ctx.assignee, done.decision, `reused open request #${open.number}`);
      }
      ctx.open.delete(subject.title);
      const issue = await create(ctx, subject, subject.body);
      return result(
        issue,
        subject,
        ctx.assignee,
        'created',
        `#${open.number} was closed while this run commented; filed a new request`,
      );
    }
    const issue = await create(ctx, subject, subject.body);
    return result(issue, subject, ctx.assignee, 'created', 'no open request with this title');
  } catch (error) {
    return { title: subject.title, decision: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
