/*
 * The "Proposal updated" request: one open `request` Issue that collects the change events of the
 * Nibfin Proposal page (Proposal R8.13). Ported from `src/gate/proposal.ts` of
 * taco3064/nibfin-e2e at commit 39f3cdde49963f1ac0fcad879abe02b66c21686f.
 */
import type { FilingClient } from '../filing/client.ts';
import { filingContext } from '../filing/context.ts';
import { fileSubject } from '../filing/file.ts';
import { fence, readIssue, REQUEST_LABEL, type Filed, type FilingContext, type RequestIssue } from '../filing/types.ts';
import { commentOnce, readBackProblems } from '../filing/write.ts';

export const PROPOSAL_TITLE = 'Proposal updated';
// nibfin-e2e writes and reads the same two markers, so their text must not change.
export const PROPOSAL_STATE_MARKER = '<!-- nibfin-e2e:proposal-updated ';
export const PROPOSAL_STATE_END = '<!-- nibfin-e2e:proposal-updated-end -->';

/** How long before the event time the search for this event's own earlier writes starts. */
const SINCE_MARGIN_MS = 60 * 60 * 1000;

/** One change of the Proposal page. */
export interface ProposalEvent {
  /** Notion's event id; it goes into a hidden marker, so the caller admits only letters, digits and hyphens. */
  id: string;
  pageId: string;
  blockIds: string[];
  /** The event time, normalized to ISO-8601 UTC. */
  timestamp: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The ISO-8601 time `text` in UTC, or undefined when it is not such a time. */
export function eventTime(text: string): string | undefined {
  return ISO.test(text) && Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : undefined;
}

export interface ProposalState {
  earliest: string;
  latest: string;
  /** The latest event time of the previous handled update, or 'none recorded'. */
  previous: string;
}

const STATE = new RegExp(`${PROPOSAL_STATE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\{.*?\\}) -->`);

export function readState(body: string): ProposalState | undefined {
  const m = STATE.exec(body);
  if (!m) return undefined;
  try {
    const s = JSON.parse(m[1] as string) as Partial<ProposalState>;
    if (typeof s.earliest === 'string' && typeof s.latest === 'string' && typeof s.previous === 'string') {
      return { earliest: s.earliest, latest: s.latest, previous: s.previous };
    }
  } catch {
    // An unreadable marker is treated as none.
  }
  return undefined;
}

/** The managed block of the body: the hidden state and the three times in English. */
export function stateBlock(state: ProposalState): string {
  return [
    `${PROPOSAL_STATE_MARKER}${JSON.stringify(state)} -->`,
    `- Earliest change event: ${state.earliest}`,
    `- Latest change event: ${state.latest}`,
    `- Previous handled update: ${state.previous}`,
    PROPOSAL_STATE_END,
  ].join('\n');
}

/** Replaces the managed block, or appends it, keeping every other part of the body. */
export function withState(body: string, state: ProposalState): string {
  const start = body.indexOf(PROPOSAL_STATE_MARKER);
  const end = body.indexOf(PROPOSAL_STATE_END);
  if (start >= 0 && end > start)
    return body.slice(0, start) + stateBlock(state) + body.slice(end + PROPOSAL_STATE_END.length);
  return `${body.trimEnd()}\n\n${stateBlock(state)}`;
}

const minIso = (a: string, b: string) => (Date.parse(a) <= Date.parse(b) ? a : b);
const maxIso = (a: string, b: string) => (Date.parse(a) >= Date.parse(b) ? a : b);

function eventText(event: ProposalEvent): string {
  return [
    `Event time: ${event.timestamp}`,
    `Notion event: ${event.id}`,
    '',
    'Page id and changed block ids:',
    '',
    fence([event.pageId, ...event.blockIds].join('\n')),
  ].join('\n');
}

function newBody(event: ProposalEvent, state: ProposalState): string {
  return [
    'The Nibfin Proposal changed. The Scope stage reads the before and after text of each change in Notion\'s version history (kept 7 days on the Free plan): it compares the page between the previous handled update and the latest change event below. Each changed block starts with its rule\'s `R` id, so the changed rules are found there; the gate does not map block ids to rules (Proposal R8.13, R8.20).',
    '',
    'Each new or changed rule gets its `coverage-map.json` entry in this repository, either the scenarios that test it or a `notE2e` reason, because the Proposal no longer marks which rules are tested (Proposal R8.15).',
    '',
    stateBlock(state),
    '',
    '## First event',
    '',
    eventText(event),
  ].join('\n');
}

/** The latest event time recorded on the most recently updated closed "Proposal updated" request. */
async function previousHandled({ gh, repository }: FilingContext): Promise<string> {
  let length = 100;
  for (let page = 1; length === 100; page++) {
    const { data } = await gh.rest<RequestIssue[]>(
      'GET',
      `/repos/${repository}/issues?state=closed&labels=${REQUEST_LABEL}&sort=updated&direction=desc&per_page=100&page=${page}`,
    );
    if (!Array.isArray(data)) throw new Error('GitHub GET closed requests: expected a list');
    for (const issue of data) {
      if (issue.pull_request || issue.title !== PROPOSAL_TITLE) continue;
      const s = readState(issue.body ?? '');
      if (s) return s.latest;
    }
    length = data.length;
  }
  return 'none recorded';
}

/** Widens the earliest and latest times of the request to include the event; writes only a changed body. */
async function patchState(
  ctx: FilingContext,
  issue: RequestIssue,
  event: ProposalEvent,
): Promise<{ issue: RequestIssue; changed: boolean }> {
  const body = issue.body ?? '';
  const old = readState(body) ?? { earliest: event.timestamp, latest: event.timestamp, previous: 'none recorded' };
  const next = {
    earliest: minIso(old.earliest, event.timestamp),
    latest: maxIso(old.latest, event.timestamp),
    previous: old.previous,
  };
  const updated = withState(body, next);
  if (updated === body) return { issue, changed: false };
  await ctx.gh.rest('PATCH', `/repos/${ctx.repository}/issues/${issue.number}`, { body: updated });
  return { issue: await readIssue(ctx, issue.number), changed: true };
}

function check(ctx: FilingContext, issue: RequestIssue, decision: Filed['decision'], reason: string): Filed {
  const problems = readBackProblems(issue, PROPOSAL_TITLE, ctx.assignee);
  if (problems.length)
    return {
      title: PROPOSAL_TITLE,
      decision: 'failed',
      number: issue.number,
      url: issue.html_url,
      reason: `read-back after "${decision}": ${problems.join('; ')}`,
    };
  return { title: PROPOSAL_TITLE, decision, number: issue.number, url: issue.html_url, reason };
}

async function fileOrUpdate(ctx: FilingContext, event: ProposalEvent): Promise<Filed> {
  const open = ctx.open.get(PROPOSAL_TITLE);
  if (open && !(open.body ?? '').includes(ctx.run.marker)) {
    const done = await commentOnce(ctx, open, `## Another event\n\n${eventText(event)}`);
    if (done.issue.state === 'open') {
      const patched = await patchState(ctx, done.issue, event);
      return check(
        ctx,
        patched.issue,
        done.decision,
        `reused open request #${open.number}${patched.changed ? '; times updated' : ''}`,
      );
    }
    ctx.open.delete(PROPOSAL_TITLE);
  } else if (open) {
    // An earlier delivery of this event created the request: only bring the times up to date.
    const patched = await patchState(ctx, await readIssue(ctx, open.number), event);
    return check(ctx, patched.issue, 'already filed', `this event filed #${open.number}`);
  }
  const previous = await previousHandled(ctx);
  const state = { earliest: event.timestamp, latest: event.timestamp, previous };
  return fileSubject(ctx, { title: PROPOSAL_TITLE, body: newBody(event, state) });
}

export type ProposalFiling = {
  client: FilingClient;
  /** The `owner/repo` the request is filed in. */
  repository: string;
  /** The login assigned to a new request. */
  assignee: string;
  event: ProposalEvent;
};

/**
 * Creates the single open "Proposal updated" request, or comments on it once per event and widens
 * its earliest and latest times. A second handling of the same event recognizes its own writes by
 * the event's marker. Never throws: a failure is returned as the decision `failed`.
 */
export async function proposalUpdated({ client, repository, assignee, event }: ProposalFiling): Promise<Filed> {
  const run = {
    marker: `<!-- nibfin-plus:notion-event ${event.id} -->`,
    // Every write for an event comes after the change it reports; the margin absorbs clock differences.
    since: new Date(Date.parse(event.timestamp) - SINCE_MARGIN_MS).toISOString(),
  };
  try {
    const ctx = await filingContext({ gh: client, repository, assignee, run }, [{ title: PROPOSAL_TITLE, body: '' }]);
    return await fileOrUpdate(ctx, event);
  } catch (error) {
    return { title: PROPOSAL_TITLE, decision: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
