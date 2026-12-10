import { githubRequest, type Failure } from '../github/app.ts';

const PAGE = 100;

/** The GitHub calls filing makes, as whatever identity the client's token has. */
export type FilingClient = {
  /**
   * Set by a client that never resends a write whose outcome is unknown. A create's `applied`
   * check may then spend extra reads to find the Issue by number, as such a client is not bound
   * by the time and subrequest limits of one invocation.
   */
  readonly findsByNumber?: true;
  /**
   * One REST call; throws when it fails. `applied` is for a write that creates something: it is
   * read before a resend and returns what the earlier send created, or undefined.
   */
  rest<T = unknown>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
    applied?: () => Promise<unknown>,
  ): Promise<{ status: number; data: T }>;
  /**
   * Every page of a list endpoint. An endpoint that wraps its list in an object takes the name of
   * that field as `key`; otherwise the answer is the list itself.
   */
  list<T = unknown>(path: string, key?: string): Promise<T[]>;
};

/** Whether GitHub's answer says it did not apply a write: a client error. */
export const refused = (status: number | null) => status !== null && status >= 400 && status < 500;

/** A call that was given up. `failure` holds what is safe to log about it. */
export class CallFailed extends Error {
  readonly failure: Failure;

  constructor(message: string, failure: Failure) {
    super(message);
    this.failure = failure;
  }
}

/** The error for a call that was given up; its message names the call and status, never a response body. */
export function failedCall(method: string, path: string, failure: Failure): CallFailed {
  const outcome = failure.status === null ? 'got no response' : `returned ${failure.status}`;
  return new CallFailed(`GitHub ${method} ${path} ${outcome}`, failure);
}

/**
 * Every page of a list endpoint, read through `rest` one page of 100 at a time. An endpoint that
 * wraps its list in an object takes the name of that field as `key`.
 */
export async function listPages<T>(rest: FilingClient['rest'], path: string, key?: string): Promise<T[]> {
  const out: T[] = [];
  const separator = path.includes('?') ? '&' : '?';
  let length = PAGE;
  for (let page = 1; length === PAGE; page += 1) {
    const { data } = await rest<unknown>('GET', `${path}${separator}per_page=${PAGE}&page=${page}`);
    const items = key === undefined ? data : (data as Record<string, unknown> | null)?.[key];
    if (!Array.isArray(items)) throw new Error(`GitHub GET ${path}: expected a list`);
    out.push(...(items as T[]));
    length = items.length;
  }
  return out;
}

/**
 * A client on an installation token. The token stays in this closure and goes only to the
 * GitHub API; error messages name the call and status, never a response body.
 */
export function filingClient(token: string): FilingClient {
  async function rest<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, applied?: () => Promise<unknown>) {
    const result = await githubRequest({ step: 'filing', method, path, bearer: token, body, applied });
    if (!result.ok) throw failedCall(method, path, result);
    return { status: result.status, data: result.data as T };
  }

  const list = <T>(path: string, key?: string) => listPages<T>(rest, path, key);

  return { rest, list };
}
