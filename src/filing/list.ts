/*
 * The public list format a workflow uploads to have its failures filed (version 2, Proposal
 * R13.12), the merging of a run's lists into requests, and the rules for a run of such a workflow
 * that left no usable list (Proposal R13.4). The workflow decides what to file; the one request
 * added here says that the run failed, or that an uploaded list could not be used.
 */
import type { FilingClient } from './client.ts';
import type { E2eLine, E2eRun, Job } from './e2e-run.ts';
import { cap, fence, type Subject } from './types.ts';

/** The most platforms the entries of one title make into sections. */
export const MAX_PLATFORMS = 16;
const MAX_TITLE = 256;
/** What a platform may be, so that the marker built from it stays a one-line comment. */
const PLATFORM = /^[A-Za-z0-9._-]{1,40}$/;
/** An Issue named as `owner/repo#number`. */
const ISSUE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d{0,9})$/;
/** The conclusions of a job that do not make its run a failed one. */
const PASSED: readonly unknown[] = ['success', 'skipped', 'neutral'];

export type ListEntry = {
  title: string;
  body: string;
  assignee?: string;
  commentOn?: { repository: string; number: number };
  platform?: string;
};

export type ParsedList = { ok: true; entries: ListEntry[] } | { ok: false; problem: string };

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isOneLine = (value: unknown): value is string => typeof value === 'string' && value !== '' && !/[\r\n]/.test(value);

/** The Issue `value` names, or undefined. A `.` or `..` part would change the API path it goes into. */
function issueNamed(value: unknown): ListEntry['commentOn'] {
  const match = typeof value === 'string' ? ISSUE.exec(value) : null;
  if (!match || [match[1], match[2]].some((part) => part === '.' || part === '..')) return undefined;
  return { repository: `${match[1]}/${match[2]}`, number: Number(match[3]) };
}

/** One entry of a list, or what is wrong with it. The answer names the field and quotes nothing. */
function parseEntry(entry: unknown, at: string): ListEntry | string {
  if (!isObject(entry)) return `${at} is not an object`;
  const { body, assignee, commentOn, platform } = entry;
  // GitHub trims a title, so an untrimmed one would never match the Issue it created.
  const title = isOneLine(entry.title) ? entry.title.trim() : '';
  if (!title || title.length > MAX_TITLE) return `${at}.title is not a line of 1 to ${MAX_TITLE} characters`;
  if (typeof body !== 'string') return `${at}.body is not a string`;
  if (assignee !== undefined && !isOneLine(assignee)) return `${at}.assignee is not a non-empty line`;
  const target = issueNamed(commentOn);
  if (commentOn !== undefined && !target) return `${at}.commentOn is not an owner/repo#number`;
  if (platform !== undefined && !(typeof platform === 'string' && PLATFORM.test(platform))) {
    return `${at}.platform is not 1 to 40 letters, digits or ._-`;
  }
  return { title, body, assignee, commentOn: target, platform: platform as string | undefined };
}

/**
 * Reads the document of a version 2 list. Fields the format does not name are ignored. A list is
 * used whole or not at all. It carries no run id or marker: it is read only from its own run.
 */
export function parseList(doc: Fields): ParsedList {
  if (!Array.isArray(doc.requests)) return { ok: false, problem: 'requests is not a list' };
  const entries: ListEntry[] = [];
  for (const [i, entry] of doc.requests.entries()) {
    const parsed = parseEntry(entry, `requests[${i}]`);
    if (typeof parsed === 'string') return { ok: false, problem: parsed };
    entries.push(parsed);
  }
  return { ok: true, entries };
}

export const listMarker = (runId: number) => `<!-- nibfin-plus:run ${runId} -->`;
const legMarker = (runId: number, platform: string) => `<!-- nibfin-plus:run ${runId} leg ${platform} -->`;
/**
 * Tells the comments of one title apart on an Issue that several entries of a run name. The title
 * is written as JSON with `>` escaped, so that it cannot end the comment.
 */
const entryMarker = (runId: number, title: string) =>
  `<!-- nibfin-plus:run ${runId} entry ${JSON.stringify(title).replace(/>/g, '\\u003e')} -->`;

export type Listed = { artifact: string; entries: readonly ListEntry[] };

/**
 * The subjects of a run's version 2 lists, read in artifact name order (in which `requests` comes
 * before `requests-<anything>`): one per title. The first entry of a title decides whether it is a platform entry, and its comment target and assignee. Later
 * entries of the title add a section for a new platform; any other is dropped and logged.
 */
export function mergeLists(
  lists: readonly Listed[],
  runId: number,
  log: (line: E2eLine) => void,
): { artifact: string; subject: Subject }[] {
  type Group = { artifact: string; first: ListEntry; sections: Map<string, string> };
  const groups = new Map<string, Group>();
  const byName = new Map(lists.map((list) => [list.artifact, list.entries]));
  for (const artifact of [...byName.keys()].sort()) {
    const entries = byName.get(artifact) as readonly ListEntry[];
    for (const entry of entries) {
      const { title, platform, body } = entry;
      const group = groups.get(title);
      if (!group) {
        groups.set(title, { artifact, first: entry, sections: new Map(platform === undefined ? [] : [[platform, body]]) });
      } else if (platform !== undefined && group.first.platform !== undefined
        && !group.sections.has(platform) && group.sections.size < MAX_PLATFORMS) {
        group.sections.set(platform, body);
      } else {
        log({ reason: 'filing-entry-dropped', artifact, title, platform: platform ?? null });
      }
    }
  }
  return [...groups].map(([title, { artifact, first, sections }]) => {
    const subject: Subject = { title, body: first.body, assignee: first.assignee };
    if (first.commentOn) subject.commentOn = { ...first.commentOn, marker: entryMarker(runId, title) };
    if (sections.size) {
      const platforms = [...sections.keys()];
      subject.legs = {
        platforms,
        markers: Object.fromEntries(platforms.map((p) => [p, legMarker(runId, p)])),
        sections: Object.fromEntries(sections),
      };
    }
    return { artifact, subject };
  });
}

type WorkflowRun = { id?: number; created_at?: string };

/**
 * The id of the earliest run of the workflow file, other than `ownRunId`, created after `since`,
 * or null when there is none.
 */
async function laterRun(client: FilingClient, repository: string, workflow: string, ownRunId: number, since: string) {
  const query = `created=${encodeURIComponent(`>=${since}`)}`;
  const runs = await client.list<WorkflowRun>(
    `/repos/${repository}/actions/workflows/${workflow}/runs?${query}`,
    'workflow_runs',
  );
  const later = runs
    .filter((run) => typeof run.id === 'number' && run.id !== ownRunId && Date.parse(run.created_at ?? '') > Date.parse(since))
    .sort((a, b) => Date.parse(a.created_at as string) - Date.parse(b.created_at as string));
  return later[0]?.id ?? null;
}

const oneLine = (name: string) => cap(name, 200).replace(/\s+/g, ' ');

export const failedJob = (job: Job) => !PASSED.includes(job.conclusion);

export type ListFailure = {
  /** Gives the client for the read of later runs; asked only when a job was cancelled. */
  client: () => Promise<FilingClient>;
  repository: string;
  /** The workflow's file name, such as `ci.yml`. */
  workflow: string;
  run: E2eRun;
  /** Whether any list of the run could be used. */
  usable: boolean;
  /** The artifacts that exist and could not be used, with what is wrong with each. */
  problems: readonly { artifact: string; problem: string }[];
  /** The jobs of the run's latest attempt that did not succeed. */
  jobs: readonly Job[];
  log: (line: E2eLine) => void;
};

/**
 * The one `Job failed` request of a run of a version 2 workflow: when an uploaded list could not be
 * used, or when there is no usable list and a job did not succeed. Without a usable list, a run
 * with a cancelled job that a newer run of the same workflow followed was interrupted by it, which
 * is not a failure, so nothing is filed.
 */
export async function listFailure(failure: ListFailure): Promise<{ artifact: string; subject: Subject } | null> {
  const { repository, workflow, run, usable, problems, jobs, log } = failure;
  if (!problems.length && (usable || !jobs.length)) return null;
  const cancelled = usable ? undefined : jobs.find((job) => job.conclusion === 'cancelled');
  let note = '';
  if (cancelled) {
    // A client that cannot be had is not an answer about later runs: it fails the caller.
    const client = await failure.client();
    try {
      const later = await laterRun(client, repository, workflow, run.id, run.since);
      if (later !== null) {
        const job = oneLine(cancelled.name ?? 'unnamed job');
        const why = 'not filed: interrupted by a newer run';
        log({ reason: 'filing-not-filed', note: why, artifact: workflow, job, laterRun: later });
        return null;
      }
      note = `no later run of the workflow was found created after ${run.since}`;
    } catch (error) {
      note = `later runs of the workflow could not be read: ${cap((error as Error).message, 300)}`;
    }
    log({ reason: 'filing-cancelled', artifact: workflow, job: oneLine(cancelled.name ?? 'unnamed job'), missing: note });
  }
  const jobLines = jobs.flatMap((job) => {
    const steps = (job.steps ?? [])
      .filter((s) => !PASSED.includes(s.conclusion))
      .map((s) => `${s.name ?? 'unnamed step'}: ${s.conclusion ?? 'no conclusion'}`);
    return [
      `- Job (${job.conclusion ?? 'no conclusion'}): ${job.html_url ?? 'no link'}`,
      '',
      fence(cap([job.name ?? 'unnamed job', ...steps].join('\n'))),
      '',
    ];
  });
  const body = [
    `The workflow run ${run.url} (attempt ${run.attempt}) of \`${workflow}\` completed.`,
    '',
    ...(problems.length
      ? [
          'Nibfin Plus could not use these uploaded lists:',
          '',
          fence(cap(problems.map((p) => `artifact ${p.artifact}: ${p.problem}`).join('\n'))),
          '',
        ]
      : ['It uploaded no list of requests.', '']),
    ...(note ? [`Cancelled but filed: ${note}`, ''] : []),
    ...(jobs.length ? ['Jobs that did not succeed, with their steps that did not succeed:', '', ...jobLines] : []),
    'Nibfin Plus files this without classifying the failure.',
  ].join('\n');
  return { artifact: workflow, subject: { title: `Job failed: ${oneLine(workflow)}`, body } };
}
