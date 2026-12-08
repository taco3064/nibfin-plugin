import { failedCall, type FilingClient } from '../../src/filing/client.ts';

export interface FakeIssue {
  number: number;
  title: string;
  state: 'open' | 'closed';
  body: string;
  labels: string[];
  assignees: string[];
  pull_request?: boolean;
  created_at: string;
  updated_at: string;
  comments: { body: string; updated_at: string }[];
}

/**
 * In-memory GitHub for filing: Issues, comments and cross-reference timelines per repository,
 * ported from the fake of nibfin-e2e's gate tests. It records every write and can throw before a
 * call (`crash`) to simulate an interrupted run. It never calls `applied`: tests of resends put
 * the real client in front of it instead.
 */
export class FakeGate implements FilingClient {
  issues = new Map<string, FakeIssue[]>();
  writes: string[] = [];
  reads: string[] = [];
  /** Throws before the call whose "METHOD path" (without query) matches, once. */
  crash?: { at: string };
  /** Applied to a created Issue: simulates GitHub silently dropping labels or assignees. */
  dropOnCreate?: { labels?: boolean; assignees?: boolean };
  /** Calls ("METHOD path", without query) that fail with the given status, for unreadable Issues. */
  deny = new Map<string, number>();
  /** Logins the assignee check accepts; it answers 404 for any other. */
  assignable = new Set<string>();
  /** Repositories the timeline reports as private. */
  privateRepos = new Set<string>();
  /** Issues ("owner/repo#number") that issue lists do not show yet; reading one by number does. */
  unlisted = new Set<string>();
  /** Issues ("owner/repo#number") whose comment list does not show their comments yet. */
  unlistedComments = new Set<string>();
  /** Runs after a matching write succeeds, for example to close an Issue meanwhile. */
  afterWrite?: (method: string, path: string) => void;
  /** Runs after a read succeeds, with its path and query. */
  afterRead?: (path: string) => void;
  clock = Date.parse('2026-11-27T10:00:00Z');

  repo(name: string): FakeIssue[] {
    let list = this.issues.get(name);
    if (!list) this.issues.set(name, (list = []));
    return list;
  }

  addIssue(repo: string, issue: Partial<FakeIssue> & { title: string }): FakeIssue {
    const list = this.repo(repo);
    const at = this.now();
    const full: FakeIssue = {
      number: list.length + 1,
      state: 'open',
      body: '',
      labels: [],
      assignees: [],
      comments: [],
      created_at: at,
      updated_at: at,
      ...issue,
    };
    list.push(full);
    return full;
  }

  now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private view(repo: string, i: FakeIssue) {
    return {
      number: i.number,
      title: i.title,
      state: i.state,
      body: i.body,
      html_url: `https://github.com/${repo}/issues/${i.number}`,
      labels: i.labels.map((name) => ({ name })),
      assignees: i.assignees.map((login) => ({ login })),
      created_at: i.created_at,
      updated_at: i.updated_at,
      ...(i.pull_request ? { pull_request: {} } : {}),
    };
  }

  /**
   * Cross-reference events for an Issue: one for every Issue in any fake repository whose body
   * contains its URL (not followed by a digit), as GitHub records a mention in a body.
   */
  private timeline(repo: string, n: number) {
    const url = `https://github.com/${repo}/issues/${n}`.toLowerCase();
    const mentions = (body: string) => {
      const text = body.toLowerCase();
      for (let at = text.indexOf(url); at >= 0; at = text.indexOf(url, at + 1)) {
        if (!/\d/.test(text[at + url.length] ?? '')) return true;
      }
      return false;
    };
    return [...this.issues].flatMap(([name, list]) =>
      list.filter((i) => mentions(i.body) && !(name === repo && i.number === n)).map((i) => this.crossReference(name, i)));
  }

  private crossReference(name: string, i: FakeIssue) {
    const repository = { full_name: name, private: this.privateRepos.has(name), owner: { login: name.split('/')[0] } };
    return { event: 'cross-referenced', source: { type: 'issue', issue: { ...this.view(name, i), repository } } };
  }

  private route(method: string, full: string, body: Record<string, unknown> | undefined): unknown {
    const url = new URL('https://api.example' + full);
    const path = url.pathname;
    const q = url.searchParams;
    const key = `${method} ${path}`;
    const fail = (status: number) => new Error(`GitHub ${method} ${path} returned ${status}`);
    if (method === 'GET') this.reads.push(full);
    if (this.crash?.at === key) {
      this.crash = undefined;
      throw new Error(`simulated crash before ${key}`);
    }
    const denied = this.deny.get(key);
    if (denied) throw fail(denied);
    const check = /^\/repos\/[^/]+\/[^/]+\/assignees\/([^/]+)$/.exec(path);
    if (check && method === 'GET') {
      if (this.assignable.has(check[1] as string)) return null;
      throw failedCall(method, path, { ok: false, reason: 'github-api-failed', step: 'filing', status: 404 });
    }
    let m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/timeline$/.exec(path);
    if (m && method === 'GET') return this.timeline(m[1] as string, Number(m[2]));
    m = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?(\/comments)?$/.exec(path);
    if (!m) throw fail(404);
    const repo = m[1] as string;
    const list = this.repo(repo);
    const n = m[2] ? Number(m[2]) : undefined;
    const issue = n === undefined ? undefined : list.find((i) => i.number === n);
    if (n !== undefined && !issue) throw fail(404);
    if (method !== 'GET') this.writes.push(key);
    if (method === 'GET' && !issue) {
      const state = q.get('state') ?? 'open';
      const labels = (q.get('labels') ?? '').split(',').filter(Boolean);
      const since = q.get('since');
      const byUpdate = q.get('sort') === 'updated' && q.get('direction') === 'desc';
      const found = list
        .filter(
          (i) =>
            !this.unlisted.has(`${repo}#${i.number}`)
            && (state === 'all' || i.state === state)
            && labels.every((l) => i.labels.includes(l))
            && (!since || i.updated_at >= since),
        )
        .sort((a, b) => (byUpdate ? Date.parse(b.updated_at) - Date.parse(a.updated_at) : b.number - a.number))
        .map((i) => this.view(repo, i));
      const page = Number(q.get('page'));
      if (!page) return found;
      const size = Number(q.get('per_page'));
      return found.slice((page - 1) * size, page * size);
    }
    if (method === 'GET' && issue && !m[3]) return this.view(repo, issue);
    if (method === 'GET' && issue) {
      if (this.unlistedComments.has(`${repo}#${issue.number}`)) return [];
      const since = q.get('since');
      return issue.comments.filter((c) => !since || c.updated_at >= since).map((c) => ({ ...c }));
    }
    if (method === 'POST' && !issue) {
      const created = this.addIssue(repo, {
        title: body?.title as string,
        body: body?.body as string,
        labels: this.dropOnCreate?.labels ? [] : (body?.labels as string[]),
        assignees: this.dropOnCreate?.assignees ? [] : (body?.assignees as string[]),
      });
      return this.view(repo, created);
    }
    if (method === 'POST' && issue && m[3]) {
      const comment = { body: body?.body as string, updated_at: this.now() };
      issue.comments.push(comment);
      issue.updated_at = comment.updated_at;
      return comment;
    }
    if (method === 'PATCH' && issue && !m[3]) {
      issue.body = body?.body as string;
      issue.updated_at = this.now();
      return this.view(repo, issue);
    }
    throw fail(404);
  }

  async rest<T>(method: string, path: string, body?: unknown) {
    const data = this.route(method, path, body as Record<string, unknown> | undefined);
    if (method === 'GET') this.afterRead?.(path);
    else this.afterWrite?.(method, path);
    return { status: 200, data: data as T };
  }

  async list<T>(path: string) {
    return (await this.rest<T[]>('GET', path)).data;
  }
}
