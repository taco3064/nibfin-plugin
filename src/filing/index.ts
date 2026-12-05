import type { FilingClient } from './client.ts';
import { fileSubject, filingContext, REQUEST_LABEL, type Carry, type Filed, type Run, type Subject } from './file.ts';

export { CallFailed, filingClient, type FilingClient } from './client.ts';
export { cap, fence, openRequests, MAX_REASON, type Carry, type Filed, type Legs, type LegText, type Run, type Subject } from './file.ts';

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A one-line HTML comment, so a marker stays hidden where it is written. */
const MARKER = /^<!--[^\n]*-->$/;
/** What an extra label of a subject may be. */
const LABEL = /^[A-Za-z0-9 _.:-]{1,50}$/;

export type Filing = {
  client: FilingClient;
  /** The `owner/repo` the requests are filed in. */
  repository: string;
  /** The login assigned to a new request. */
  assignee: string;
  run: Run;
  subjects: readonly Subject[];
  /**
   * Shared by successive filings of one run, so that each counts what the earlier ones wrote. It
   * starts as `{ records: [] }`; this filing adds its own writes to it.
   */
  carry?: Carry;
};

/** What makes the input unusable, or undefined. The answer never quotes the input. */
function inputProblem({ repository, assignee, run, subjects }: Filing): string | undefined {
  if (!REPOSITORY.test(repository)) return 'repository is not an owner/repo name';
  if (!assignee) return 'assignee is empty';
  if (!MARKER.test(run.marker)) return 'run marker is not a one-line HTML comment';
  if (Number.isNaN(Date.parse(run.since))) return 'run start is not a date';
  for (const { legs, labels } of subjects) {
    if (labels?.some((l) => !LABEL.test(l) || l === REQUEST_LABEL)) return 'an extra label is unusable';
    for (const platform of legs?.platforms ?? []) {
      if (!MARKER.test(legs?.markers[platform] ?? '')) return 'a leg marker is missing or not a one-line HTML comment';
    }
  }
  return undefined;
}

const failAll = (subjects: readonly Subject[], reason: string): Filed[] =>
  subjects.map(({ title }) => ({ title, decision: 'failed', reason }));

/**
 * Files each subject as a `request` Issue, or on an Issue that already stands for it, and returns
 * one decision per subject in input order. It does not decide what to file. Invalid input fails
 * every subject without a call, and so does a failure to read what filing needs.
 */
export async function fileRequests(filing: Filing): Promise<Filed[]> {
  const { client, repository, assignee, run, subjects, carry } = filing;
  const problem = inputProblem(filing);
  if (problem) return failAll(subjects, `invalid filing input: ${problem}`);
  let context;
  try {
    context = await filingContext({ gh: client, repository, assignee, run }, subjects, carry);
  } catch (error) {
    return failAll(subjects, error instanceof Error ? error.message : String(error));
  }
  const out: Filed[] = [];
  for (const subject of subjects) out.push(await fileSubject(context, subject));
  return out;
}
