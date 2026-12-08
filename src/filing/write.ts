/*
 * Writing requests and comments: the markers a write carries, the creates and comments, and the
 * read-back that decides how each one ended.
 */

import { CallFailed } from './client.ts';
import { legsMarked, remember, wrote } from './context.ts';
import {
  commentsPath,
  containsAll,
  issuesPath,
  labelNames,
  MAX_BODY,
  readIssue,
  REQUEST_LABEL,
  sinceQuery,
  type Comment,
  type Filed,
  type FilingContext,
  type Legs,
  type RequestIssue,
  type Run,
  type Subject,
} from './types.ts';

/** What a login may be made of; anything else is never put in an API path. */
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;

/** Who a new request is assigned to. */
export interface Chosen {
  login: string;
  /** The login the subject named, when it could not be assigned. */
  notAssignable?: string;
}

/**
 * The login the subject names, when GitHub says it can be assigned in the target repository;
 * otherwise the filing's assignee. A check that fails for another reason is thrown.
 */
async function assigneeFor(ctx: FilingContext, { assignee }: Subject): Promise<Chosen> {
  if (!assignee || assignee === ctx.assignee) return { login: ctx.assignee };
  const fallback = { login: ctx.assignee, notAssignable: assignee };
  if (!LOGIN.test(assignee)) return fallback;
  try {
    await ctx.gh.rest('GET', `/repos/${ctx.repository}/assignees/${assignee}`);
  } catch (error) {
    if (error instanceof CallFailed && error.failure.status === 404) return fallback;
    throw error;
  }
  return { login: assignee };
}

/**
 * What a read-back found wrong; empty when the Issue is the open, labelled request. The assignee
 * is checked only when one is given.
 */
export function readBackProblems(issue: RequestIssue, title: string, assignee?: string): string[] {
  const problems: string[] = [];
  if (issue.title !== title) problems.push(`title is ${JSON.stringify(issue.title)}`);
  if (issue.state !== 'open') problems.push(`state is ${issue.state}`);
  if (!labelNames(issue).includes(REQUEST_LABEL)) problems.push(`label ${REQUEST_LABEL} is missing`);
  if (assignee !== undefined && !(issue.assignees ?? []).some((a) => a.login === assignee)) {
    problems.push(`${assignee} is not assigned`);
  }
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

export const markersOf = (legs: Legs, platforms: readonly string[]) => platforms.map((p) => legs.markers[p] as string);

/** The text for exactly `platforms`, in that order. */
export function legText(legs: Legs, platforms: readonly string[]): string {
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
export async function postComment(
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

/** Creates a request with its labels and assignee in one call; returns the re-read Issue. */
export async function create(
  ctx: FilingContext,
  subject: Subject,
  text: string,
  legMarkers: readonly string[] = [],
): Promise<{ issue: RequestIssue; assignee: Chosen }> {
  const { title, labels = [] } = subject;
  const assignee = await assigneeFor(ctx, subject);
  const { data } = await ctx.gh.rest<RequestIssue>(
    'POST',
    issuesPath(ctx.repository),
    {
      title,
      body: withMarker(ctx.run, text, legMarkers),
      labels: [REQUEST_LABEL, ...labels],
      assignees: [assignee.login],
    },
    () => createdBySend(ctx, title, [ctx.run.marker, ...legMarkers]),
  );
  remember(ctx.known, title, data.number);
  wrote(ctx, { title, number: data.number, created: true, legs: [...legsMarked(legMarkers, [subject])] });
  const issue = await readIssue(ctx, data.number);
  ctx.open.set(title, issue);
  return { issue, assignee };
}

/**
 * The decision for an Issue as read back. `assigned` is given only for a request this call
 * created: other writes leave the assignees alone, so they are not judged.
 */
export function result(
  issue: RequestIssue,
  subject: Subject,
  decision: Filed['decision'],
  reason: string,
  assigned?: Chosen,
): Filed {
  const problems = readBackProblems(issue, subject.title, assigned?.login);
  // Only a request this call created is expected to carry the subject's extra labels.
  const extra = decision === 'created' ? (subject.labels ?? []) : [];
  problems.push(...extra.filter((l) => !labelNames(issue).includes(l)).map((l) => `label ${l} is missing`));
  const filed: Filed = { title: subject.title, decision, number: issue.number, url: issue.html_url, reason };
  if (problems.length) {
    filed.decision = 'failed';
    filed.reason = `read-back after "${decision}": ${problems.join('; ')}`;
  }
  if (assigned?.notAssignable !== undefined) {
    filed.notAssignable = assigned.notAssignable;
    filed.reason += `; ${assigned.notAssignable} cannot be assigned; assigned the owner`;
  }
  return filed;
}

/**
 * "Already filed" for an Issue this run wrote to: read back when it is open, reported as closed
 * (without the open-state check) when Scope closed it meanwhile.
 */
export async function alreadyFiled(ctx: FilingContext, subject: Subject, number: number, what: string): Promise<Filed> {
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
  return result(issue, subject, 'already filed', `this run filed ${what} on #${number}`);
}
