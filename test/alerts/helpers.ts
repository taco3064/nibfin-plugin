/*
 * The setup the alert tests share: the installation and job objects in memory, and a fake GitHub
 * behind `fetch`, with fake `code_scanning_alert` and `dependabot_alert` payloads.
 */
import { createHmac } from 'node:crypto';
import { mock, type Mock } from 'node:test';

import { AlertJob, type AlertJobStorage } from '../../src/alerts/job.ts';
import worker, { type Env } from '../../src/index.ts';
import { putSection, type AlertFunction, type AlertRecord } from '../../src/settings/store.ts';
import { FakeGate } from '../filing/fake.ts';
import { JobMemory, Namespace } from '../notion/fake.ts';
import { environment, FakeGitHub, MemoryObjects } from '../settings/fake.ts';

export const REPO = 'Acme/one';
export const TITLE = 'CodeQL alerts';
export const DEPENDABOT_TITLE = 'Dependency vulnerabilities';

const TITLES: Record<AlertFunction, string> = { codeql: TITLE, dependabot: DEPENDABOT_TITLE };
const EVENTS: Record<AlertFunction, string> = { codeql: 'code_scanning_alert', dependabot: 'dependabot_alert' };
export const SETTER = { id: 5, login: 'alice' };

export const sha = (n: number) => n.toString(16).padStart(40, '0');

export type AlertOver = {
  action?: string;
  ref?: string;
  commit_oid?: string;
  number?: number;
  tool?: string;
  alert?: Record<string, unknown>;
  instance?: Record<string, unknown>;
};

/** A `code_scanning_alert` payload as GitHub documents it, with invented values. */
export function payload(over: AlertOver = {}) {
  const { action = 'created', ref = 'refs/heads/main', commit_oid: oid = sha(1), number = 1, tool = 'CodeQL' } = over;
  return {
    action,
    ref,
    commit_oid: oid,
    installation: { id: 1 },
    repository: { id: 10, full_name: REPO, default_branch: 'main' },
    alert: {
      number,
      html_url: `https://github.com/${REPO}/security/code-scanning/${number}`,
      state: 'open',
      dismissed_at: null,
      tool: { name: tool },
      rule: { id: 'js/sql-injection', severity: 'error', security_severity_level: 'high', description: 'not kept' },
      most_recent_instance: {
        ref: 'refs/heads/main',
        commit_sha: sha(1),
        location: { path: 'src/db.ts', start_line: 7 },
        message: { text: 'not kept' },
        ...over.instance,
      },
      ...over.alert,
    },
  };
}

export type DependabotOver = { action?: string; number?: number; alert?: Record<string, unknown> };

/** A `dependabot_alert` payload as GitHub documents it, with invented values. */
export function dependabotPayload({ action = 'created', number = 1, alert }: DependabotOver = {}) {
  return {
    action,
    installation: { id: 1 },
    repository: { id: 10, full_name: REPO, default_branch: 'main' },
    alert: {
      number,
      html_url: `https://github.com/${REPO}/security/dependabot/${number}`,
      state: 'open',
      dismissed_at: null,
      auto_dismissed_at: null,
      fixed_at: null,
      dismissed_comment: 'not kept',
      dependency: { package: { name: 'left-pad', ecosystem: 'npm' }, manifest_path: 'web/package-lock.json' },
      security_advisory: {
        ghsa_id: 'GHSA-c2qf-rxjj-qqgw',
        cve_id: 'CVE-2022-25883',
        summary: 'not kept',
        description: 'not kept',
        references: [{ url: 'https://example.com/not-kept' }],
      },
      security_vulnerability: {
        severity: 'high',
        vulnerable_version_range: '< 1.3.1',
        first_patched_version: { identifier: '1.3.1' },
      },
      ...alert,
    },
  };
}

type Pull = { merged_at: string | null; head: { ref: string; repo: { id: number } | null } };

export const pull = (issue: number, mergedAt = '2026-12-01T00:00:00Z', repository = 10): Pull =>
  ({ merged_at: mergedAt, head: { ref: `nibfin/issue-${issue}`, repo: { id: repository } } });

export class World {
  readonly github = new FakeGitHub();
  readonly gate = new FakeGate();
  readonly objects = new MemoryObjects();
  readonly jobs: Namespace<JobMemory>;
  readonly env: Env;
  readonly output: Mock<typeof console.log>;
  /** Every fetch, as `METHOD path`, with its body. */
  calls: { call: string; body: string }[] = [];
  /** The pull requests of each commit; any other commit has none. */
  pulls = new Map<string, Pull[]>();
  /** Answers that replace the default ones, by `METHOD path` (without the query). */
  answers = new Map<string, () => Response>();
  /** The alerts GitHub lists as open for the function, and how many one page holds. */
  open: Record<string, unknown>[] = [];
  pageSize = 100;
  /** The status of the list, in place of its answer. */
  listStatus: number | null = null;
  /** Permissions a token is refused for, with the status. */
  refused = new Map<string, number>();
  /** Background work of the webhook. */
  private pending: Promise<unknown>[] = [];

  /** The function whose alerts `enable`, `deliver`, the job and the records are about. */
  function: AlertFunction;

  constructor(name: AlertFunction = 'codeql') {
    this.function = name;
    mock.restoreAll();
    this.output = mock.method(console, 'log', () => {});
    this.jobs = new Namespace(() => new JobMemory(), (storage, request) => this.job(storage).fetch(request));
    this.objects.env = { ALERT_JOB: this.jobs };
    this.env = environment(this.objects, { ALERT_JOB: this.jobs });
    this.github.add(1, 'Acme', [10, 'one'], [11, 'two']);
    // The tests of the webhook path start with the read of the open alerts done: its own tests start it.
    this.settleReads();
    this.gate.clock = Date.now();
    this.github.install();
    const github = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      const route = `${init.method} ${pathname}`;
      const body = init.body === undefined ? '' : String(init.body);
      this.calls.push({ call: route, body });
      const replaced = this.answers.get(route);
      if (replaced) return replaced();
      const list = /^\/repos\/[^/]+\/[^/]+\/(?:dependabot|code-scanning)\/alerts$/.test(pathname);
      if (list) return this.list(pathname, new URL(url).searchParams);
      const refused = route.endsWith('/access_tokens')
        ? Object.keys((JSON.parse(body) as { permissions?: object }).permissions ?? {}).find((name) => this.refused.has(name))
        : undefined;
      if (refused) return Response.json({}, { status: this.refused.get(refused) });
      const commit = /\/commits\/([0-9a-f]+)\/pulls$/.exec(pathname)?.[1];
      if (commit) return Response.json(this.pulls.get(commit) ?? []);
      if (/^\/repos\/[^/]+\/[^/]+\/(issues|assignees)/.test(pathname)) {
        try {
          const { data } = await this.gate.rest(init.method as string, pathname + search, body ? JSON.parse(body) : undefined);
          return Response.json(data);
        } catch {
          return Response.json({}, { status: 404 });
        }
      }
      return github(url, init);
    });
  }

  /** One page of the list of open alerts, with the `Link` header GitHub gives while more follow. */
  private list(pathname: string, query: URLSearchParams): Response {
    if (this.listStatus !== null) return Response.json({}, { status: this.listStatus });
    const from = Number(query.get('after') ?? 0);
    const page = this.open.slice(from, from + this.pageSize);
    const headers = new Headers();
    if (from + this.pageSize < this.open.length) {
      headers.set('Link', `<https://api.github.com${pathname}?state=open&per_page=${this.pageSize}&after=${from + this.pageSize}>; rel="next"`);
    }
    return Response.json(page, { headers });
  }

  /** The listed form of the open alerts `numbers` of the function. */
  listed(numbers: number[], over: (number: number) => Record<string, unknown> = () => ({})): void {
    this.open = numbers.map((number) => ({
      ...(this.function === 'codeql' ? payload({ number }).alert : dependabotPayload({ number }).alert),
      ...over(number),
    }));
  }

  /** Delivers the alarm of the installation object, which wakes the jobs of the reads that start. */
  async wake(): Promise<void> {
    await this.objects.alarm();
  }

  job(storage: JobMemory): AlertJob {
    return new AlertJob({ storage: storage as unknown as AlertJobStorage }, this.env);
  }

  /** Marks the read of the open alerts done for the function's repositories, as it is once it has run. */
  settleReads(repositories = [10]): void {
    for (const repository of repositories) {
      this.objects.storage(1).data.set(`alert-scan:${this.function}:${repository}`, { state: 'done' });
    }
  }

  /** Turns the function on; the read of the open alerts is done only when `read` is not set. */
  async enable(repository = 10, read = false): Promise<void> {
    const section = { setBy: SETTER, setAt: '2026-12-10T00:00:00.000Z' };
    await putSection(1, this.objects.store(), { id: repository, fullName: REPO }, this.function, section);
    if (!read) this.settleReads([repository]);
  }

  /** Sends a signed webhook and waits for its background work. */
  async deliver(body: unknown = this.function === 'codeql' ? payload() : dependabotPayload(), env: Env = this.env): Promise<[number, string]> {
    return this.event(EVENTS[this.function], body, env);
  }

  /** Sends a signed webhook of any event and waits for its background work. */
  async event(name: string, body: unknown, env: Env = this.env): Promise<[number, string]> {
    const text = JSON.stringify(body);
    const headers = {
      'X-GitHub-Event': name,
      'X-GitHub-Delivery': 'delivery-1',
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(text).digest('hex')}`,
    };
    const request = new Request('https://plus.example/github', { method: 'POST', headers, body: text });
    const response = await worker.fetch(request, env, { waitUntil: (promise) => void this.pending.push(promise) });
    await Promise.all(this.pending.splice(0));
    return [response.status, await response.text()];
  }

  get storage(): JobMemory {
    return this.jobs.storage(`${this.function}#1#10`);
  }

  /** The subrequests so far: fetches and object calls. */
  private subrequests(): number {
    return this.calls.length + this.objects.sent.length;
  }

  /** Runs one alarm of the job and returns the subrequests it made. A thrown step leaves the alarm set. */
  async step(): Promise<number> {
    const before = this.subrequests();
    this.storage.alarm = null;
    try {
      await this.job(this.storage).alarm();
    } catch {
      this.storage.alarm = Date.now();
    }
    return this.subrequests() - before;
  }

  /** Runs alarms until none is set; returns the subrequests of each step. */
  async run(): Promise<number[]> {
    const steps: number[] = [];
    while (this.storage.alarm !== null) {
      steps.push(await this.step());
      if (steps.length > 100) throw new Error('the job does not end');
    }
    return steps;
  }

  requests() {
    return this.gate.repo(REPO).filter((issue) => issue.title === TITLES[this.function]);
  }

  /** The record of an alert, as the installation object holds it. */
  record(number = 1): AlertRecord | undefined {
    return this.objects.storage(1).data.get(`alert:${this.function}:10:${number}`) as AlertRecord | undefined;
  }

  reasons(): string[] {
    return this.output.mock.calls.map((call) => (JSON.parse(String(call.arguments[0])) as { reason: string }).reason);
  }

  /** The writes to GitHub so far. */
  writes(): string[] {
    return this.gate.writes;
  }
}
