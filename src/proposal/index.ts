/*
 * The "Spec updated" request: one open `request` Issue that collects the change events of a
 * repository's spec, from its mapped Notion page or from the Worker Proposal (Proposal R13.5, R8.13).
 * Ported from `src/gate/proposal.ts` of
 * taco3064/nibfin-e2e at commit 39f3cdde49963f1ac0fcad879abe02b66c21686f.
 */
import type { FilingClient } from '../filing/client.ts';
import { filingContext } from '../filing/context.ts';
import { fileSubject } from '../filing/file.ts';
import {
  commentsPath,
  fence,
  readIssue,
  REQUEST_LABEL,
  sinceQuery,
  type Comment,
  type Filed,
  type FilingContext,
  type RequestIssue,
} from '../filing/types.ts';
import { alreadyFiled, commentOnce, readBackProblems } from '../filing/write.ts';
import type { WorkerEvent } from './payload.ts';

export const SPEC_TITLE = 'Spec updated';
/** The title requests had before; an open one still counts as the repository's open request. */
export const LEGACY_TITLE = 'Proposal updated';
const TITLES = [SPEC_TITLE, LEGACY_TITLE];
// nibfin-e2e writes and reads the same two markers, so their text must not change.
export const PROPOSAL_STATE_MARKER = '<!-- nibfin-e2e:proposal-updated ';
export const PROPOSAL_STATE_END = '<!-- nibfin-e2e:proposal-updated-end -->';

/** How long before the event time the search for this event's own earlier writes starts. */
const SINCE_MARGIN_MS = 60 * 60 * 1000;

/** What changed on the page, as far as it could be read. */
export interface Changes {
  /** Rule ids (`R<section>.<number>`) that changed blocks start with. */
  rules: string[];
  /** Headings of the changed sections. */
  sections: string[];
  /** Changed blocks that gave neither a rule id nor a section, with why. */
  blocks: { id: string; note: string }[];
  /** Whether the page's properties changed. */
  properties: boolean;
}

/** One change of a Notion page. */
export interface NotionEvent {
  /** Notion's event id; it goes into a hidden marker, so the caller admits only letters, digits and hyphens. */
  id: string;
  pageId: string;
  blockIds: string[];
  /** The event time, normalized to ISO-8601 UTC. */
  timestamp: string;
  /** Absent when the page is not read. Its texts must hold no HTML comment opening. */
  changes?: Changes;
}

/** One change of a spec, from either source; only the Worker's form has a `version`. */
export type ProposalEvent = NotionEvent | WorkerEvent;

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

/** The most unread or removed blocks listed one by one; the id list below holds them all. */
const MAX_LISTED_BLOCKS = 100;

const listed = (title: string, lines: string[]) => (lines.length ? ['', `${title}:`, '', fence(lines.join('\n'))] : []);

/** The listing of what changed; text from Notion is only ever inside a fence. */
function changeText({ rules, sections, blocks, properties }: Changes): string[] {
  const notes = blocks.slice(0, MAX_LISTED_BLOCKS).map(({ id, note }) => `${id} (${note})`);
  if (blocks.length > MAX_LISTED_BLOCKS) notes.push(`and ${blocks.length - MAX_LISTED_BLOCKS} more`);
  return [
    ...(properties ? ['', 'Page properties changed.'] : []),
    ...listed('Changed rules', rules),
    ...listed('Changed sections', sections),
    ...listed('Changed blocks without a rule or section', notes),
  ];
}

const RULE_ID = /^R\d+\.\d+$/;

/** The listing of one Worker Proposal version; text from the payload is only ever inside a fence. */
function versionText(event: WorkerEvent): string[] {
  const { project, version, previous } = event;
  // A comment opening in the name could pass for one of the hidden markers.
  const name = project.name.replace(/\s+/g, ' ').replaceAll('<!--', '<! --');
  let others = 0;
  const rules = (title: string, ids: string[]) => {
    const known = ids.filter((id) => RULE_ID.test(id));
    others += ids.length - known.length;
    return listed(title, known);
  };
  const lists = [
    ...rules('Added rules', event.added),
    ...rules('Changed rules', event.changed),
    ...rules('Deleted rules', event.deleted),
  ];
  return [
    `Version ${previous} → ${version}: read it in the Nibfin MCP version diff from version ${previous} to version ${version}.`,
    ...listed('Project name and id', [name, project.id]),
    ...lists,
    ...(others ? ['', `${others} entries that are not rule ids.`] : []),
    ...(event.text ? ['', 'Content without rule ids changed.'] : []),
    ...(event.truncated ? ['', 'The Worker cut the id lists; the version diff has them all.'] : []),
  ];
}

function eventText(event: ProposalEvent): string {
  if ('version' in event) return [`Event time: ${event.timestamp}`, ...versionText(event)].join('\n');
  return [
    `Event time: ${event.timestamp}`,
    `Notion event: ${event.id}`,
    ...(event.changes ? changeText(event.changes) : []),
    '',
    'Page id and changed block ids:',
    '',
    fence([event.pageId, ...event.blockIds].join('\n')),
  ].join('\n');
}

function newBody(event: ProposalEvent, state: ProposalState): string {
  const intro = 'version' in event
    ? 'The Worker Proposal of the project below changed. To read the text before and after each change, use the Nibfin MCP version diff between the versions listed in each event.'
    : 'The Notion page mapped to this repository changed. To read the text before and after each change, compare the page in Notion\'s version history between the previous handled update and the latest change event below.';
  return [
    intro,
    '',
    stateBlock(state),
    '',
    '## First event',
    '',
    eventText(event),
  ].join('\n');
}

/** The latest event time recorded on the most recently updated closed request. */
async function previousHandled({ gh, repository }: FilingContext): Promise<string> {
  let length = 100;
  for (let page = 1; length === 100; page++) {
    const { data } = await gh.rest<RequestIssue[]>(
      'GET',
      `/repos/${repository}/issues?state=closed&labels=${REQUEST_LABEL}&sort=updated&direction=desc&per_page=100&page=${page}`,
    );
    if (!Array.isArray(data)) throw new Error('GitHub GET closed requests: expected a list');
    for (const issue of data) {
      if (issue.pull_request || !TITLES.includes(issue.title)) continue;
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
  // A reused request keeps the title it has; any other title is a problem.
  const title = TITLES.includes(issue.title) ? issue.title : SPEC_TITLE;
  const problems = readBackProblems(issue, title, ctx.assignee);
  if (problems.length)
    return {
      title,
      decision: 'failed',
      number: issue.number,
      url: issue.html_url,
      reason: `read-back after "${decision}": ${problems.join('; ')}`,
    };
  return { title, decision, number: issue.number, url: issue.html_url, reason };
}

/** The open request with the lowest number, under either title. */
function openRequest(ctx: FilingContext): RequestIssue | undefined {
  const found = TITLES.flatMap((title) => ctx.open.get(title) ?? []);
  return found.sort((a, b) => a.number - b.number)[0];
}

/**
 * The event with the time that its earlier write, `written`, recorded. The Worker's payload carries
 * no time, so a second delivery has a later one, which must not widen the request's times.
 */
function asRecorded(event: ProposalEvent, written: unknown): ProposalEvent {
  if (!('version' in event)) return event;
  const time = eventTime(/^Event time: (\S+)$/m.exec(String(written))?.[1] ?? '');
  return time ? { ...event, timestamp: time } : event;
}

/** For a Worker event this run already commented, the event with the time that comment recorded. */
async function asCommented(ctx: FilingContext, number: number, event: ProposalEvent): Promise<ProposalEvent> {
  if (!('version' in event)) return event;
  const path = `${commentsPath(ctx.repository, number)}?${sinceQuery(ctx.run)}`;
  const comments = await ctx.gh.list<Comment>(path);
  return asRecorded(event, comments.find((comment) => comment.body?.includes(ctx.run.marker))?.body);
}

async function fileOrUpdate(ctx: FilingContext, event: ProposalEvent): Promise<Filed> {
  for (let open = openRequest(ctx); open; open = openRequest(ctx)) {
    if ((open.body ?? '').includes(ctx.run.marker)) {
      // An earlier delivery of this event created the request: only bring the times up to date.
      const issue = await readIssue(ctx, open.number);
      const patched = await patchState(ctx, issue, asRecorded(event, issue.body));
      return check(ctx, patched.issue, 'already filed', `this event filed #${open.number}`);
    }
    const done = await commentOnce(ctx, open, `## Another event\n\n${eventText(event)}`);
    if (done.issue.state === 'open') {
      const handled = done.decision === 'already commented' ? await asCommented(ctx, open.number, event) : event;
      const patched = await patchState(ctx, done.issue, handled);
      return check(
        ctx,
        patched.issue,
        done.decision,
        `reused open request #${open.number}${patched.changed ? '; times updated' : ''}`,
      );
    }
    ctx.open.delete(open.title);
  }
  // `fileSubject` knows a closed request of this event only under the new title.
  const closed = (ctx.runIssues.get(LEGACY_TITLE) ?? []).find((found) => found.issue.state !== 'open');
  if (closed) return alreadyFiled(ctx, { title: LEGACY_TITLE, body: '' }, closed.issue.number, 'this event');
  const previous = await previousHandled(ctx);
  const state = { earliest: event.timestamp, latest: event.timestamp, previous };
  return fileSubject(ctx, { title: SPEC_TITLE, body: newBody(event, state) });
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
 * Creates the single open "Spec updated" request, or comments on it once per event and widens
 * its earliest and latest times. A second handling of the same event recognizes its own writes by
 * the event's marker. Never throws: a failure is returned as the decision `failed`.
 */
export async function specUpdated({ client, repository, assignee, event }: ProposalFiling): Promise<Filed> {
  const run = {
    marker: 'version' in event
      ? `<!-- nibfin-plus:proposal-version ${event.project.id} ${event.version} -->`
      : `<!-- nibfin-plus:notion-event ${event.id} -->`,
    // Every write for an event comes after the change it reports; the margin absorbs clock differences.
    since: new Date(Date.parse(event.timestamp) - SINCE_MARGIN_MS).toISOString(),
  };
  try {
    const subjects = TITLES.map((title) => ({ title, body: '' }));
    const ctx = await filingContext({ gh: client, repository, assignee, run }, subjects);
    return await fileOrUpdate(ctx, event);
  } catch (error) {
    return { title: SPEC_TITLE, decision: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
