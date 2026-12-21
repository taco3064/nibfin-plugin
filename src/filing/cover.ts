/*
 * The covering lookup (Proposal R8.20): finds an open Issue whose `Origin:` lines lead to an earlier
 * request with the same title, and comments there instead of filing again.
 */

import { legsMarked, mayWrite, wrote } from './context.ts';
import {
  commentsPath,
  issuesPath,
  labelNames,
  readIssue,
  REQUEST_LABEL,
  sinceQuery,
  type Comment,
  type Filed,
  type FilingContext,
  type Legs,
  type RequestIssue,
  type Subject,
} from './types.ts';
import { legText, markersOf, postComment } from './write.ts';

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
 * which title the comment stands in for (Proposal R8.20). The paragraph ends with "instead of filing
 * `<title>` again." and carries no Proposal rule id, because users read it. nibfin-e2e's failure
 * history matches only the earlier form, which ended with "again (Proposal R8.20).", on comments
 * already written. Only version 1 requests lists reach this function, and nibfin-e2e writes
 * version 2.
 */
export function coverIntro(rootUrl: string, chain: readonly string[], title: string): string {
  return (
    `The earlier request ${rootUrl} leads here through Origin lines (${chain.join(' → ')}); `
    + `the gate comments here instead of filing \`${title}\` again.\n\n`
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
export async function coveringIssues(ctx: FilingContext, title: string): Promise<CoverLookup> {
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
export async function coverLegs(
  ctx: FilingContext,
  subject: Subject,
  legs: Legs,
  missing: readonly string[],
  found: Cover[],
  before: string,
): Promise<{ filed: Filed } | { file: string[]; why: string }> {
  const covers: Cover[] = [];
  for (const cover of found) {
    if (await mayWrite(ctx, cover.repo)) covers.push(cover);
  }
  if (!covers.length) {
    return { file: [...missing], why: 'no covering Issue is in a repository Plus may write to; ' };
  }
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
