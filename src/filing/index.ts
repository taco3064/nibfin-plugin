import type { FilingClient } from './client.ts';
import { filingContext } from './context.ts';
import { fileSubject } from './file.ts';
import {
  REQUEST_LABEL,
  type Carry,
  type Filed,
  type FilingContext,
  type Run,
  type SharedReads,
  type Subject,
  type Target,
} from './types.ts';

export { CallFailed, filingClient, type FilingClient } from './client.ts';
export { openRequests } from './context.ts';
export { cap, fence, MAX_REASON, type Carry, type Filed, type Legs, type LegText, type Run, type Subject } from './types.ts';

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A one-line HTML comment, so a marker stays hidden where it is written. */
const isMarker = (text: string) =>
  text.startsWith('<!--') && text.slice(4).endsWith('-->') && !text.includes('\n');
/** What an extra label of a subject may be. */
const LABEL = /^[A-Za-z0-9 _.:-]{1,50}$/;

export type Filing = {
  client: FilingClient;
  /** The `owner/repo` the requests are filed in. */
  repository: string;
  /** The login assigned to a new request whose subject names none that can be assigned. */
  assignee: string;
  run: Run;
  /** See `Target.setter`. */
  setter?: Target['setter'];
  subjects: readonly Subject[];
  /**
   * Shared by successive filings of one run, so that each counts what the earlier ones wrote. It
   * starts as `{ records: [] }`; this filing adds its own writes to it.
   */
  carry?: Carry;
};

/** What makes the input unusable, or undefined. The answer never quotes the input. */
function inputProblem({ repository, assignee, run, subjects }: Omit<Filing, 'client'>): string | undefined {
  if (!REPOSITORY.test(repository)) return 'repository is not an owner/repo name';
  if (!assignee) return 'assignee is empty';
  if (!isMarker(run.marker)) return 'run marker is not a one-line HTML comment';
  if (Number.isNaN(Date.parse(run.since))) return 'run start is not a date';
  for (const { legs, labels, assignee: named } of subjects) {
    if (named !== undefined && typeof named !== 'string') return 'a subject assignee is not a string';
    if (labels?.some((l) => !LABEL.test(l) || l === REQUEST_LABEL)) return 'an extra label is unusable';
    for (const platform of legs?.platforms ?? []) {
      if (!isMarker(legs?.markers[platform] ?? '')) return 'a leg marker is missing or not a one-line HTML comment';
    }
  }
  return undefined;
}

const failAll = (subjects: readonly Subject[], reason: string): Filed[] =>
  subjects.map(({ title }) => ({ title, decision: 'failed', reason }));

/** Every subject failed with the reason, when the input is unusable; undefined when it is usable. */
export function filingProblem(filing: Omit<Filing, 'client'>): Filed[] | undefined {
  const problem = inputProblem(filing);
  return problem ? failAll(filing.subjects, `invalid filing input: ${problem}`) : undefined;
}

/**
 * Reads what filing needs (see `filingContext`); `shared` is the run's snapshot, or what reads it. A
 * failed read fails every subject, with the message of the error.
 */
export async function startFiling(
  filing: Filing,
  shared?: SharedReads | (() => Promise<SharedReads>),
): Promise<{ context: FilingContext } | { failed: Filed[] }> {
  const { client, repository, assignee, run, setter, subjects, carry } = filing;
  try {
    const snapshot = typeof shared === 'function' ? await shared() : shared;
    return { context: await filingContext({ gh: client, repository, assignee, run, setter }, subjects, carry, snapshot) };
  } catch (error) {
    return { failed: failAll(subjects, error instanceof Error ? error.message : String(error)) };
  }
}

/**
 * Files each subject as a `request` Issue, or on an Issue that already stands for it, and returns
 * one decision per subject in input order. It does not decide what to file. Invalid input fails
 * every subject without a call, and so does a failure to read what filing needs.
 */
export async function fileRequests(filing: Filing): Promise<Filed[]> {
  const problem = filingProblem(filing);
  if (problem) return problem;
  const started = await startFiling(filing);
  if ('failed' in started) return started.failed;
  const out: Filed[] = [];
  for (const subject of filing.subjects) out.push(await fileSubject(started.context, subject));
  return out;
}
