/*
 * The setup the language check tests share: the installation, job and release objects in memory,
 * and a fake GitHub behind `fetch` with a repository's default branch, tree and version files.
 */
import { createHmac } from 'node:crypto';
import { mock, type Mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';
import { LanguageJob, type LanguageJobStorage } from '../../src/languages/job.ts';
import { UpgradeJob } from '../../src/upgrades/job.ts';
import type { Release } from '../../src/releases/source.ts';
import { putSection } from '../../src/settings/store.ts';
import { FakeGate } from '../filing/fake.ts';
import { JobMemory, Namespace } from '../notion/fake.ts';
import { environment, FakeGitHub, MemoryObjects } from '../settings/fake.ts';

export const REPO = 'Acme/one';
export const TITLE = 'Language security updates';
export const SETTER = { id: 5, login: 'alice' };

export const release = (version: string, over: Partial<Release> = {}): Release => ({
  version,
  line: version.split('.')[0] as string,
  date: '2026-12-01',
  security: true,
  fixVersions: [version],
  announcement: `https://nodejs.org/en/blog/release/v${version}`,
  cves: [],
  severity: null,
  notice: 1,
  ...over,
});

export class World {
  readonly github = new FakeGitHub();
  readonly gate = new FakeGate();
  readonly objects = new MemoryObjects();
  readonly jobs: Namespace<JobMemory>;
  readonly env: Env;
  readonly output: Mock<typeof console.log>;
  /** Every fetch, as `METHOD path`, with its body. */
  calls: { call: string; body: string }[] = [];
  /** The version files of the repository, by path. */
  files = new Map<string, string>();
  /** What the shared release object answers; null makes it fail. */
  languages: unknown[] | null = [{
    language: 'node',
    readAt: '2026-12-22T00:00:00Z',
    releases: [release('24.5.0', { cves: ['CVE-2026-1'], severity: 'high' })],
    lines: [{ line: '24', end: '2028-04-30' }],
  }];

  releaseReads = 0;
  /** Runs when the release data is read, to change the world between two steps. */
  onRelease: () => Promise<void> = async () => {};
  permission = 'admin';
  branch = 'main';
  truncated = false;
  /** Answers that replace the default ones, by `METHOD path` (without the query). */
  answers = new Map<string, () => Response>();
  private pending: Promise<unknown>[] = [];

  /** The function checked: the security check by default, or the upgrade check. */
  readonly kind: 'language' | 'language-upgrade';
  private readonly name: string;
  private readonly Job: typeof LanguageJob;

  constructor(kind: 'language' | 'language-upgrade' = 'language') {
    this.kind = kind;
    this.name = kind === 'language' ? 'language' : 'upgrade';
    this.Job = kind === 'language' ? LanguageJob : UpgradeJob;
    mock.restoreAll();
    this.output = mock.method(console, 'log', () => {});
    this.jobs = new Namespace(() => new JobMemory(), (storage, request) =>
      new this.Job({ storage: storage as unknown as LanguageJobStorage }, this.env).fetch(request));
    const releases = {
      idFromName: (name: string) => ({ name }),
      get: () => ({
        fetch: async () => {
          this.releaseReads += 1;
          await this.onRelease();
          return this.languages ? Response.json({ languages: this.languages }) : new Response('failed', { status: 500 });
        },
      }),
    };
    this.env = environment(this.objects, kind === 'language' ? { LANGUAGE_JOB: this.jobs, LANGUAGE_RELEASES: releases } : { UPGRADE_JOB: this.jobs, LANGUAGE_RELEASES: releases });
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
      if (route === `GET /repos/${REPO}`) return Response.json({ default_branch: this.branch });
      if (route === `GET /repos/${REPO}/git/trees/${this.branch}`) {
        const tree = [...this.files].map(([path, text], at) => ({ path, type: 'blob', sha: (at + 1).toString(16).padStart(40, '0'), size: text.length }));
        return Response.json({ tree: [{ path: 'src', type: 'tree', sha: 'x' }, ...tree], truncated: this.truncated });
      }
      const blob = /\/git\/blobs\/([0-9a-f]{40})$/.exec(pathname)?.[1];
      if (blob) {
        const text = [...this.files.values()][parseInt(blob, 16) - 1] as string;
        return Response.json({ content: Buffer.from(text).toString('base64'), encoding: 'base64' });
      }
      if (pathname.endsWith('/permission')) return Response.json({ permission: this.permission, user: { id: 5 } });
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

  /** Turns the function on for repository 10, with alice as its owner. */
  async enable(repository = 10): Promise<void> {
    await putSection(1, this.objects.store(), { id: repository, fullName: REPO }, this.kind, { setBy: SETTER, setAt: '2026-12-10T00:00:00.000Z' });
  }

  get storage(): JobMemory {
    return this.jobs.storage(`${this.name}:1`);
  }

  /** Asks for a check of repository 10 the way the save route does. */
  async wake(repositories: { id: number; fullName: string; account?: unknown }[] = [{ id: 10, fullName: REPO }]): Promise<Response> {
    const stub = this.jobs.get(this.jobs.idFromName(`${this.name}:1`));
    return stub.fetch(new Request('https://language-job/wake', { method: 'POST', body: JSON.stringify({ installationId: 1, repositories }) }));
  }

  private subrequests(): number {
    return this.calls.length + this.objects.sent.length;
  }

  /** Runs one alarm of the job and returns the subrequests it made. A thrown step leaves the alarm set. */
  async step(): Promise<number> {
    const before = this.subrequests();
    this.storage.alarm = null;
    try {
      await new this.Job({ storage: this.storage as unknown as LanguageJobStorage }, this.env).alarm();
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

  requests() {
    return this.gate.repo(REPO).filter((issue) => issue.title === TITLE);
  }

  reasons(): string[] {
    return this.output.mock.calls.map((call) => (JSON.parse(String(call.arguments[0])) as { reason: string }).reason);
  }

  /** The installation object's keys that hold records of the function. */
  recordKeys(): string[] {
    return this.objects.keys(1).filter((key) => key.startsWith(this.kind === 'language' ? 'language' : 'upgrade'));
  }
}
