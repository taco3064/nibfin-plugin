/*
 * The `client_payload` of the `nibfin-proposal-updated` dispatch, which the Nibfin App sends to a
 * project's repositories for each new version of the Worker Proposal (Proposal R14.11).
 */

/** One version of a project's Worker Proposal, as the dispatch reports it. */
export interface WorkerEvent {
  /** The id goes into a hidden marker, so only letters, digits, hyphens and underscores are admitted. */
  project: { id: string; name: string };
  version: number;
  previous: number;
  added: string[];
  changed: string[];
  deleted: string[];
  /** Whether content without rule ids changed. */
  text: boolean;
  /** Whether the sender cut the id lists. */
  truncated: boolean;
  /** When the dispatch was received, in ISO-8601 UTC; the payload carries no time. */
  timestamp: string;
}

const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_NAME = 100;

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isCount = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;
const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';

type Fields = Partial<Record<Exclude<keyof WorkerEvent, 'project' | 'timestamp'>, unknown>> & {
  project?: { id?: unknown; name?: unknown } | null;
};

/** The event of a payload received at `timestamp`; null when the payload does not fit. */
export function workerEvent(payload: unknown, timestamp: string): WorkerEvent | null {
  const fields = (payload ?? {}) as Fields;
  const { id, name } = fields.project ?? {};
  const { version, previous, added, changed, deleted, text = false, truncated = false } = fields;
  if (typeof id !== 'string' || !PROJECT_ID.test(id) || typeof name !== 'string' || name.length > MAX_NAME) return null;
  if (!isCount(version, 1) || !isCount(previous, 0)) return null;
  if (!isStrings(added) || !isStrings(changed) || !isStrings(deleted) || !isFlag(text) || !isFlag(truncated)) return null;
  return { project: { id, name }, version, previous, added, changed, deleted, text, truncated, timestamp };
}
