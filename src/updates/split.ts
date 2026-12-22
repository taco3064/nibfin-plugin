/*
 * Finds an open Issue split from a request: one whose body has an `Origin:` line that points to
 * the request, seen as a cross-reference on the request's timeline. Issue bodies are untrusted, so
 * the line is only compared with the request's own URL.
 */
import { CallFailed } from '../filing/client.ts';
import { ORIGIN_LINE } from '../filing/cover.ts';
import type { FilingContext, RequestIssue } from '../filing/types.ts';

interface TimelineEvent {
  event?: string;
  source?: { type?: string; issue?: RequestIssue };
}

/**
 * The first open Issue (not a pull request) whose `Origin:` line points to issue `number` of
 * `fullName`, or null. A request that is deleted (410), missing or transferred (404) has none;
 * any other failure is thrown.
 */
export async function openSplit(ctx: FilingContext, fullName: string, number: number): Promise<RequestIssue | null> {
  const url = `https://github.com/${fullName}/issues/${number}`.toLowerCase();
  let events: TimelineEvent[];
  try {
    events = await ctx.gh.list<TimelineEvent>(`/repos/${fullName}/issues/${number}/timeline`);
  } catch (error) {
    if (error instanceof CallFailed && (error.failure.status === 404 || error.failure.status === 410)) return null;
    throw error;
  }
  for (const { event, source } of events) {
    const issue = source?.issue;
    if (event !== 'cross-referenced' || source?.type !== 'issue' || !issue || issue.pull_request) continue;
    if (issue.state !== 'open') continue;
    const named = (issue.body ?? '').split('\n').some((line) => ORIGIN_LINE.exec(line.trim())?.[1]?.toLowerCase() === url);
    if (named) return issue;
  }
  return null;
}
