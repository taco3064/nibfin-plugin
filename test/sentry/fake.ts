/*
 * An in-memory GitHub and Sentry behind `fetch`, for the Sentry tests: filing's fake GitHub, with
 * the other endpoints these tests reach. Ported from the fake of
 * `dashboard/src/sentry-relay/file/` of taco3064/gh-nibfin at commit
 * e8f3ed12a4f44f4963d2e8de210b39b9606621cb.
 */
import { mock } from 'node:test';

import { buildPayload, type SentryIssue } from '../../src/sentry/payload.ts';
import { FakeGate, type FakeIssue } from '../filing/fake.ts';
import { webhookIssue } from './testing.ts';

export const REPO = 'taco3064/gh-nibfin';
export const SHA = 'a'.repeat(40);
export const GITHUB = 'https://api.github.com';
export const SENTRY = 'https://de.sentry.io/api/0/';
export const INSTALLATION_TOKEN = 'test-installation-token';
export const SENTRY_TOKEN = 'test-sentry-token';
/** Found only in the bodies the fake answers with, so a test can look for leaks. */
export const ANSWER_DETAIL = 'secret detail';

/** `before`: fail without effect; `after`: apply the effect, then fail; `throw`: no answer. */
export type Fault = 'before' | 'after' | 'throw';

export function sentryIssue(overrides: Partial<SentryIssue> = {}): SentryIssue {
  return { ...(buildPayload('created', webhookIssue()) as SentryIssue), ...overrides };
}

export function frame(filename: string, lineNo = 10, raw = 'https://taco3064.github.io/gh-nibfin/_astro/index.abc123.js') {
  return {
    frame: { filename, absPath: filename, inApp: true, lineNo, colNo: 5, function: 'render' },
    raw: { filename: raw, absPath: raw, inApp: true, lineNo: 1, colNo: 9999 },
  };
}

export function sentryEvent(frames: ReturnType<typeof frame>[], opts: { release?: unknown; errors?: unknown[] } = {}) {
  const library = { filename: 'https://cdn.example/lib.js', inApp: false, lineNo: 1 };
  return {
    eventID: 'e1',
    release: 'release' in opts ? opts.release : { version: SHA },
    errors: opts.errors ?? [],
    entries: [
      { type: 'breadcrumbs', data: { values: [] } },
      {
        type: 'exception',
        data: {
          values: [
            {
              type: 'TypeError',
              stacktrace: { frames: [library, ...frames.map((f) => f.frame)] },
              rawStacktrace: { frames: [library, ...frames.map((f) => f.raw)] },
            },
          ],
        },
      },
    ],
  };
}

export type Sent = { method: string; url: string; auth: string | null; signal: AbortSignal };

export class FakeSite extends FakeGate {
  /** Successful runs of the deploy workflow by commit, with the event and branch that started them. */
  greenRuns = new Map<string, { event: string; branch: string; conclusion: string }>([
    [SHA, { event: 'push', branch: 'main', conclusion: 'success' }],
  ]);

  trees = new Map<string, { paths: string[]; truncated?: boolean }>([
    [SHA, { paths: ['dashboard/src/app/pages/index.astro', 'dashboard/src/components/diagram.tsx', 'dashboard/src/lib/format.ts'] }],
  ]);

  event: unknown = sentryEvent([frame('../../src/components/diagram.tsx', 42)]);
  sentryStatus = 200;
  /** Faults by "METHOD path", the path relative to the repository, each used once in order. */
  faults = new Map<string, Fault[]>();
  requests: Sent[] = [];
  /** Answers of `sentry.io`, where the public integration asks for a new token. */
  renewals: (() => Response)[] = [];
  /** Reads with this token are answered 401. */
  expired: string | null = null;

  /** Adds an open request by hand, created a week before the fake's clock. */
  open(title: string, opts: Partial<FakeIssue> = {}, repo = REPO): FakeIssue {
    return this.addIssue(repo, {
      title,
      body: 'opened by hand',
      labels: ['request'],
      assignees: ['taco3064'],
      created_at: '2026-11-20T00:00:00Z',
      ...opts,
    });
  }

  fault(key: string, ...modes: Fault[]): void {
    this.faults.set(key, [...(this.faults.get(key) ?? []), ...modes]);
  }

  posts(suffix: string): number {
    return this.requests.filter((r) => r.method === 'POST' && r.url.endsWith(suffix)).length;
  }

  /** Routes the global `fetch` to this fake. */
  install(): void {
    mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      this.requests.push({ method, url, auth: new Headers(init.headers).get('Authorization'), signal: init.signal as AbortSignal });
      if (url.startsWith('https://sentry.io/api/0/')) return (this.renewals.shift() as () => Response)();
      if (url.startsWith(SENTRY)) {
        if (this.expired && new Headers(init.headers).get('Authorization') === `Bearer ${this.expired}`) {
          return Response.json({}, { status: 401 });
        }
        if (this.sentryStatus !== 200) return Response.json({ detail: ANSWER_DETAIL }, { status: this.sentryStatus });
        return Response.json(this.event);
      }
      if (!url.startsWith(GITHUB + '/')) throw new Error(`unexpected host: ${url}`);
      return this.github(method, new URL(url), init.body as string | undefined);
    });
  }

  private async github(method: string, url: URL, body: string | undefined): Promise<Response> {
    if (url.pathname.endsWith('/installation')) return Response.json({ id: 42 });
    if (url.pathname === '/app/installations/42/access_tokens') {
      return Response.json({ token: INSTALLATION_TOKEN }, { status: 201 });
    }
    const [, repo, path] = /^\/repos\/([^/]+\/[^/]+)\/(.*)$/.exec(url.pathname) ?? [];
    const failed = (status: number) => Response.json({ message: ANSWER_DETAIL }, { status });
    if (!repo || path === undefined) return failed(404);
    const fault = this.faults.get(`${method} ${path}`)?.shift();
    if (fault === 'throw') throw new TypeError(`fetch failed: ${ANSWER_DETAIL}`);
    if (fault === 'before') return failed(502);

    // The admin who saved the connection still is one.
    if (/^collaborators\/[^/]+\/permission$/.test(path)) return Response.json({ permission: 'admin', user: { id: 5 } });

    if (/^actions\/workflows\/[^/]+\/runs$/.test(path)) {
      const q = url.searchParams;
      const run = this.greenRuns.get(q.get('head_sha') ?? '');
      const green = !!run && run.branch === q.get('branch') && run.event === q.get('event')
        && run.conclusion === q.get('status');
      return Response.json({ total_count: green ? 1 : 0, workflow_runs: [] });
    }
    const sha = /^git\/trees\/([0-9a-f]{40})$/.exec(path)?.[1];
    if (sha) {
      const tree = this.trees.get(sha);
      if (!tree) return failed(404);
      return Response.json({
        sha,
        truncated: tree.truncated ?? false,
        tree: [{ path: 'dashboard/src', type: 'tree' }, ...tree.paths.map((p) => ({ path: p, type: 'blob' }))],
      });
    }

    let data: unknown;
    try {
      ({ data } = await this.rest(method as 'GET' | 'POST', url.pathname + url.search, body && JSON.parse(body)));
    } catch (error) {
      return failed(Number(/returned (\d+)/.exec((error as Error).message)?.[1] ?? 500));
    }
    if (fault === 'after') return failed(502);
    if (Array.isArray(data)) {
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      data = data.slice((page - 1) * per, page * per);
    }
    return Response.json(data, { status: method === 'POST' ? 201 : 200 });
  }
}
