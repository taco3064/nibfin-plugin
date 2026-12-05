import { githubRequest, type Failure } from '../github/app.ts';

const PAGE = 100;

/** The GitHub calls filing makes, as whatever identity the client's token has. */
export type FilingClient = {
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

/** A call that was given up. `failure` holds what is safe to log about it. */
export class CallFailed extends Error {
  readonly failure: Failure;

  constructor(message: string, failure: Failure) {
    super(message);
    this.failure = failure;
  }
}

/**
 * A client on an installation token. The token stays in this closure and goes only to the
 * GitHub API; error messages name the call and status, never a response body.
 */
export function filingClient(token: string): FilingClient {
  async function rest<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, applied?: () => Promise<unknown>) {
    const result = await githubRequest({ step: 'filing', method, path, bearer: token, body, applied });
    if (!result.ok) {
      const outcome = result.status === null ? 'got no response' : `returned ${result.status}`;
      throw new CallFailed(`GitHub ${method} ${path} ${outcome}`, result);
    }
    return { status: result.status, data: result.data as T };
  }

  async function list<T>(path: string, key?: string): Promise<T[]> {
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

  return { rest, list };
}
