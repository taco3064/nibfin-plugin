/*
 * The setup the Dependency updates tests share: the installation and job objects in memory, and a
 * fake GitHub behind `fetch` with a repository's `.nibfin/settings.json`, permission and Issues.
 */
import { createHmac } from 'node:crypto';
import { mock, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { putSection } from '../../src/settings/store.ts';
import { UpdatesJob, type UpdatesJobStorage } from '../../src/updates/job.ts';
import { FakeGate } from '../filing/fake.ts';
import { JobMemory, Namespace } from '../notion/fake.ts';
import { environment, FakeGitHub, MemoryObjects } from '../settings/fake.ts';

export const REPO = 'Acme/one';
export const TITLE = 'Dependency updates';
export const SETTER = { id: 5, login: 'alice' };
export const SET_AT = '2026-12-10T00:00:00.000Z';
export const DAY = 24 * 60 * 60 * 1000;
export const sha = (n: number) => n.toString(16).padStart(40, '0');

/** What `.nibfin/settings.json` holds, or null for none. */
export type Config = Record<string, unknown> | null;
export const VERIFY_CONFIG = { verify: { test: { workflow: 'ci.yml' } } };

export class World {
  readonly github = new FakeGitHub();
  readonly gate = new FakeGate();
  readonly objects = new MemoryObjects();
  readonly jobs: Namespace<JobMemory>;
  readonly env: Env;
  readonly output: Mock<typeof console.log>;
  /** Every fetch, as `METHOD path`, with its body. */
  calls: { call: string; body: string }[] = [];
  config: Config = VERIFY_CONFIG;
  /** Answers that replace the default ones, by `METHOD path` (without the query). */
  answers = new Map<string, () => Response>();
  permission = 'admin';
  private pending: Promise<unknown>[] = [];

  constructor(binding = true) {
    mock.restoreAll();
    this.output = mock.method(console, 'log', () => {});
    this.jobs = new Namespace(() => new JobMemory(), (storage, request) =>
      new UpdatesJob({ storage: storage as unknown as UpdatesJobStorage }, this.env).fetch(request));
    this.env = environment(this.objects, binding ? { UPDATES_JOB: this.jobs } : {});
    this.github.add(1, 'Acme', [10, 'one'], [11, 'two']);
    this.gate.clock = Date.now();
    this.github.install();
    const github = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      const route = `${init.method ?? 'GET'} ${pathname}`;
      const body = init.body === undefined ? '' : String(init.body);
      this.calls.push({ call: route, body });
      const replaced = this.answers.get(route);
      if (replaced) return replaced();
      if (route === `GET /repos/${REPO}/contents/.nibfin/settings.json`) {
        if (!this.config) return Response.json({}, { status: 404 });
        return Response.json({ content: Buffer.from(JSON.stringify(this.config)).toString('base64') });
      }
      if (pathname.endsWith('/permission')) return Response.json({ permission: this.permission, user: { id: 5 } });
      if (/^\/repos\/[^/]+\/[^/]+\/(issues|assignees)/.test(pathname)) {
        try {
          const { data } = await this.gate.rest(init.method as string, pathname + search, body ? JSON.parse(body) : undefined);
          return Response.json(data);
        } catch (error) {
          const status = Number(/returned (\d+)/.exec((error as Error).message)?.[1] ?? 404);
          return Response.json({}, { status });
        }
      }
      return github(url, init);
    });
  }

  /** Turns the function on for repository 10, with alice as its owner. */
  async enable(filing: unknown = undefined): Promise<void> {
    const store = this.objects.store();
    await putSection(1, store, { id: 10, fullName: REPO }, 'updates', { setBy: SETTER, setAt: SET_AT });
    if (filing) await putSection(1, store, { id: 10, fullName: REPO }, 'filing', filing);
  }

  get storage(): JobMemory {
    return this.jobs.storage('updates:1:10');
  }

  /** The stored record of the function's section, and of the last request. */
  section(): { setAt: string; gateLost?: { missing: string[] }; off?: true } {
    return (this.objects.storage(1).data.get('repo:10') as { sections: { updates: never } }).sections.updates;
  }

  filed(): { at: string; number: number } | undefined {
    return this.objects.storage(1).data.get('updates-filed:10') as { at: string; number: number } | undefined;
  }

  private subrequests(): number {
    return this.calls.length + this.objects.sent.length;
  }

  /** Runs one alarm of the job and returns the subrequests it made. A thrown step leaves the alarm set. */
  async step(): Promise<number> {
    const before = this.subrequests();
    this.storage.alarm = null;
    try {
      await new UpdatesJob({ storage: this.storage as unknown as UpdatesJobStorage }, this.env).alarm();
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

  /** Sends a signed webhook and waits for its background work. */
  async deliver(event: string, payload: unknown): Promise<[number, string]> {
    const text = JSON.stringify(payload);
    const headers = {
      'X-GitHub-Event': event,
      'X-GitHub-Delivery': 'delivery-1',
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(text).digest('hex')}`,
    };
    const request = new Request('https://plus.example/github', { method: 'POST', headers, body: text });
    const response = await worker.fetch(request, this.env, { waitUntil: (promise) => void this.pending.push(promise) });
    await Promise.all(this.pending.splice(0));
    return [response.status, await response.text()];
  }

  /** Delivers a gated pass the way GitHub sends it, and runs the job it wakes. */
  async pass(trigger: 'verify' | string = 'verify'): Promise<number[]> {
    if (trigger === 'verify') await this.deliver('status', statusPayload());
    else await this.deliver('workflow_run', runPayload({ path: trigger }));
    return this.run();
  }

  requests() {
    return this.gate.repo(REPO).filter((issue) => issue.title === TITLE);
  }

  reasons(): string[] {
    return this.output.mock.calls.flatMap((call) => {
      try {
        return [(JSON.parse(String(call.arguments[0])) as { reason: string }).reason];
      } catch {
        return [];
      }
    });
  }
}

const repository = { id: 10, full_name: REPO, default_branch: 'main' };

/** A `status` payload of the verification line passing on the default branch. */
export const statusPayload = (over: Record<string, unknown> = {}) => ({
  context: 'Nibfin · verify',
  state: 'success',
  sha: sha(1),
  branches: [{ name: 'main' }],
  installation: { id: 1 },
  repository,
  ...over,
});

/** A `workflow_run` payload, completed with success on the default branch of the repository itself. */
export const runPayload = (over: Record<string, unknown> = {}) => ({
  action: 'completed',
  installation: { id: 1 },
  repository,
  workflow_run: {
    id: 77,
    run_attempt: 1,
    path: '.github/workflows/ci.yml',
    conclusion: 'success',
    head_branch: 'main',
    run_started_at: '2026-12-22T00:00:00Z',
    head_repository: { id: 10 },
    ...over,
  },
});
