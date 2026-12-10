/*
 * A client that lets the filing rules run across several invocations. The rules (`file.ts` and the modules it imports) are
 * ordinary sequential code that makes GitHub calls one after another. Each call here is the next
 * entry of a journal: a recorded call is answered from the journal without a fetch, and a new one
 * is made live, recorded, and counted against a budget. When the budget is spent the client
 * suspends: the unit of work the rules were running is abandoned and later run again from its
 * start, answering from the journal until it reaches the first call not yet made.
 *
 * Every answer, live or replayed, is the same trimmed value (see `project`), so the rules see
 * identical data on every pass. The rules make no use of a clock or of randomness, so the same
 * answers give the same calls in the same order.
 */
import { githubRequest, type Failure } from '../github/app.ts';
import { failedCall, listPages, refused, type FilingClient } from './client.ts';

/**
 * How many times a write is sent in all, as many as `githubRequest` attempts a call. Only a send
 * that GitHub answered with a 4xx status, so did not apply, is followed by another.
 */
export const MAX_SENDS = 4;

/**
 * Bounds one send of a write. Creating an Issue can take GitHub longer than a read's bound, and it
 * still creates the Issue after the client gives up. GitHub ends a request of its own after 10
 * seconds, so with this margin a send normally gets an answer. A filing step runs in a Durable
 * Object alarm, which has 15 minutes of wall time: far more than its 8 live calls can take, even
 * if each were a write send.
 */
export const WRITE_TIMEOUT_MS = 30_000;

type Call = { method: 'GET' | 'POST' | 'PATCH'; path: string };

/** One call of the journal. A write waits as `pending` between its first send and its outcome. */
export type JournalEntry =
  | (Call & { kind: 'done'; status: number; data: unknown })
  | (Call & { kind: 'failed'; failure: Failure })
  | (Call & { kind: 'pending'; sends: number; status: number | null });

/** What ends a unit of work early, other than its own result. */
export type Halt =
  /** The budget is spent; run the unit again from its start in the next step. */
  | { halt: 'suspended' }
  /** A recorded call differs from the one the code makes now: the journal no longer fits the code. */
  | { halt: 'mismatch' }
  /** A token could not be minted or the journal could not be saved; the step fails. */
  | { halt: 'error'; error: unknown };

/** The fields of GitHub's answers that the filing rules read; every other field is dropped. */
const KEPT = new Set([
  'number',
  'title',
  'html_url',
  'state',
  'body',
  'labels',
  'assignees',
  'pull_request',
  'name',
  'login',
  'event',
  'source',
  'type',
  'issue',
  'repository',
  'full_name',
  'private',
  'owner',
]);

/**
 * The lines of a body that a marker or an `Origin:` link can be on: the rules only look for
 * one-line HTML comments and for lines that start with `Origin: ` once trimmed.
 */
function trimBody(body: string): string {
  return body.split('\n').filter((line) => line.includes('<!--') || line.trim().startsWith('Origin: ')).join('\n');
}

/**
 * An answer reduced to the fields the filing rules use, so that it is small enough to be stored.
 * Applying it to its own result changes nothing. A pull request is only a flag.
 */
export function project(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(project);
  if (value === null || typeof value !== 'object') return value;
  // A collaborator's permission: of the account only the id is read, to tell it from a namesake.
  if ('permission' in value) {
    const { permission, user } = value as { permission: unknown; user?: { id?: unknown } | null };
    return { permission, user: { id: user?.id } };
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (!KEPT.has(key)) continue;
    if (key === 'body' && typeof field === 'string') out[key] = trimBody(field);
    else out[key] = key === 'pull_request' ? Boolean(field) : project(field);
  }
  return out;
}

/** The path of a read of one Issue. */
const ONE_ISSUE = /^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/;

export type JournaledClient = {
  client: FilingClient;
  /** Settles with the first thing that ends the unit early; never settles when none does. */
  halted: Promise<Halt>;
};

/**
 * A `FilingClient` over `journal`, which it extends in place. At most `budget` live calls are
 * made; `persist` saves the journal, and is called before a write is sent so that a step cut off
 * during the send is known to have sent. Lists must be plain arrays: no wrapper `key` is kept.
 *
 * A write is sent once at a time. After a failed send, `applied` is read, through this client, so
 * those reads are journaled, counted and resumable too. When it does not find the write, only a
 * 4xx answer allows another send (up to `MAX_SENDS` in all). Without an answer, or with a 5xx or
 * an unreadable 2xx, the effect is unknown and no read can prove the write was not applied, so it
 * is given up. A `pending` entry found on replay with no status had a send of unknown effect: it
 * is read, and never sent again.
 *
 * When a call cannot be answered, the returned promise never settles and `halted` does, so that
 * the `catch` blocks of the rules never see the reason.
 */
export function journaledClient(options: {
  token: () => Promise<string>;
  journal: JournalEntry[];
  budget: number;
  persist: () => Promise<void>;
  /** Keeps the whole body of a read of one Issue, for rules that write that body back. */
  wholeIssueBody?: boolean;
}): JournaledClient {
  const { token, journal, persist } = options;
  let left = options.budget;
  let at = 0;
  let stop: (halt: Halt) => void;
  const halted = new Promise<Halt>((resolve) => {
    stop = resolve;
  });
  const halt = (reason: Halt): Promise<never> => {
    stop(reason);
    return new Promise<never>(() => {});
  };
  let bearer: Promise<string> | undefined;

  type Settled = Extract<JournalEntry, { kind: 'done' | 'failed' }>;

  /** What is recorded of an answer. */
  function keep(method: string, path: string, data: unknown): unknown {
    const kept = project(data);
    if (!options.wholeIssueBody || method !== 'GET' || !ONE_ISSUE.test(path)) return kept;
    return { ...(kept as object), body: (data as { body?: unknown }).body };
  }

  /** Records the outcome of the call at `here`, drops the reads that followed it, and answers as a replay would. */
  function finish<T>(here: number, entry: Settled): { status: number; data: T } {
    journal.length = here;
    journal.push(entry);
    at = here + 1;
    if (entry.kind === 'failed') throw failedCall(entry.method, entry.path, entry.failure);
    return { status: entry.status, data: entry.data as T };
  }

  /** Spends one live call, or halts when the budget is spent or no token can be had. */
  async function spend(): Promise<string> {
    if (left <= 0) return halt({ halt: 'suspended' });
    left -= 1;
    try {
      return await (bearer ??= token());
    } catch (error) {
      return halt({ halt: 'error', error });
    }
  }

  async function rest<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, applied?: () => Promise<unknown>) {
    const here = at++;
    const found = journal[here];
    if (found && (found.method !== method || found.path !== path)) return halt({ halt: 'mismatch' });
    if (found && found.kind !== 'pending') {
      if (found.kind === 'failed') throw failedCall(method, path, found.failure);
      return { status: found.status, data: found.data as T };
    }

    if (!applied) {
      const result = await githubRequest({ step: 'filing', method, path, bearer: await spend(), body });
      return finish<T>(here, result.ok
        ? { method, path, kind: 'done', status: result.status, data: keep(method, path, result.data) }
        : { method, path, kind: 'failed', failure: result });
    }

    const state = found ?? { method, path, kind: 'pending' as const, sends: 0, status: null };
    for (;;) {
      if (state.sends > 0) {
        let earlier: unknown;
        try {
          earlier = await applied();
        } catch {
          // Resending without knowing could create a duplicate.
          break;
        }
        if (earlier !== undefined) return finish<T>(here, { method, path, kind: 'done', status: state.status ?? 200, data: earlier });
        // A write that may still have been applied: resending without knowing could create a duplicate.
        if (!refused(state.status)) break;
      }
      if (state.sends >= MAX_SENDS) break;
      const bearerToken = await spend();
      state.sends += 1;
      // The saved entry must not carry the previous answer: a step cut off during this send replays as unknown.
      state.status = null;
      // The reads of the last check no longer say anything about what this send does.
      journal.length = here;
      journal.push(state);
      at = here + 1;
      try {
        await persist();
      } catch (error) {
        return halt({ halt: 'error', error });
      }
      const result = await githubRequest({ step: 'filing', method, path, bearer: bearerToken, body, attempts: 1, timeoutMs: WRITE_TIMEOUT_MS });
      if (result.ok) return finish<T>(here, { method, path, kind: 'done', status: result.status, data: project(result.data) });
      state.status = result.status;
    }
    return finish<T>(here, { method, path, kind: 'failed', failure: { ok: false, reason: 'github-api-failed', step: 'filing', status: state.status } });
  }

  function list<T>(path: string, key?: string): Promise<T[]> {
    if (key !== undefined) throw new Error('a journaled list is a plain array');
    return listPages<T>(rest, path);
  }

  return { client: { rest, list, findsByNumber: true }, halted };
}
