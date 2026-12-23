import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { MAX_TRIES, type JobStorage } from '../../src/filing/job.ts';
import { changed, merge } from '../../src/releases/advisories.ts';
import { goSource } from '../../src/releases/go.ts';
import { LanguageReleases } from '../../src/releases/object.ts';
import { pythonSource } from '../../src/releases/python.ts';
import type { Advisory, LanguageData, ReleaseSource } from '../../src/releases/source.ts';

const advisory = (id: string, revision: string, fixVersions: string[] = []): Advisory => ({
  id,
  revision,
  ranges: [],
  fixVersions,
  link: `https://x/${id}`,
  cves: [],
  severity: null,
  notice: 0,
});
const data = (advisories: Advisory[]): LanguageData => ({ language: 'go', readAt: '', releases: [], lines: [], advisories });

describe('changed and merge', () => {
  const previous = data([advisory('A', '1'), advisory('B', '1'), advisory('C', '1')]);
  const index = [{ id: 'A', revision: '1' }, { id: 'B', revision: '2' }, { id: 'D', revision: '1' }];

  it('lists new ids and changed revisions', () => {
    assert.deepEqual(changed(index, previous).map(({ id }) => id), ['B', 'D']);
    assert.deepEqual(changed(index, null).map(({ id }) => id), ['A', 'B', 'D']);
  });

  it('keeps unchanged ones, replaces re-read ones, and drops removed and left-out ones', () => {
    const merged = merge(
      [...index, { id: 'E', revision: '1' }],
      [{ advisory: advisory('B', '2') }, { advisory: advisory('D', '1') }, { advisory: null }],
      previous,
    );
    assert.deepEqual(merged.map(({ id, revision }) => [id, revision]), [['A', '1'], ['B', '2'], ['D', '1']]);
    assert.deepEqual(merge([{ id: 'A', revision: '1' }], [], null), []);
  });
});

class FakeStorage implements JobStorage {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string) {
    const value = this.data.get(key);
    return value === undefined ? undefined : structuredClone(value) as T;
  }

  async put(entries: Record<string, unknown>) {
    for (const [key, value] of Object.entries(entries)) this.data.set(key, structuredClone(value));
  }

  async delete(keys: string[]) {
    return keys.filter((key) => this.data.delete(key)).length;
  }

  async list({ prefix }: { prefix: string }) {
    return new Map([...this.data].filter(([key]) => key.startsWith(prefix)));
  }

  async getAlarm() {
    return this.alarm;
  }

  async setAlarm(time: number) {
    this.alarm = time;
  }
}

const GO_INDEX = 'https://vuln.go.dev/index/modules.json';
const goUrl = (id: string) => `https://vuln.go.dev/ID/${id}.json`;
const TREE = 'https://api.github.com/repos/psf/advisory-database/git/trees/main?recursive=1';
const rawUrl = (id: string) => `https://raw.githubusercontent.com/psf/advisory-database/main/advisories/python/${id}.json`;
const cveUrl = (id: string) => `https://cveawg.mitre.org/api/cve/${id}`;
const sha = (n: number) => String(n).repeat(40).slice(0, 40);

const goIndex = (...rows: Array<[string, string]>) =>
  JSON.stringify([{ path: 'stdlib', vulns: rows.map(([id, modified]) => ({ id, modified })) }]);
const goOsv = (id: string, fixed: string) =>
  JSON.stringify({ id, aliases: ['CVE-2026-0001'], affected: [{ package: { name: 'stdlib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] }] }] });
const tree = (...rows: Array<[string, string]>) =>
  JSON.stringify({ truncated: false, tree: rows.map(([id, hash]) => ({ path: `advisories/python/${id}.json`, type: 'blob', sha: hash })) });
const psfOsv = (id: string, cve?: string) => JSON.stringify({ id, aliases: cve ? [cve] : [] });
const cveRecord = (lessThan: string) => JSON.stringify({ containers: { cna: {
  affected: [{ product: 'CPython', versions: [{ version: '3.14.0', lessThan, status: 'affected' }] }],
  metrics: [{ cvssV4_0: { baseSeverity: 'HIGH' } }],
} } });

let storage: FakeStorage;
let sources: Record<string, () => Response | Promise<Response>>;
let requested: string[];
let logs: string[];
let now: number;

const make = (list: readonly ReleaseSource[]) => new LanguageReleases({ storage }, {}, list, []);
const stored = (language: string) => storage.data.get(`data:${language}`) as LanguageData | undefined;
const notices = (language: string) => stored(language)?.advisories.map(({ id, notice }) => [id, notice]);
const parts = () => [...storage.data.keys()].filter((key) => key.startsWith('part:'));

/** Pokes after an hour and runs alarms until none is left; returns how many ran. */
async function read(object: LanguageReleases): Promise<number> {
  now += 61 * 60 * 1000;
  await object.fetch();
  let ran = 0;
  while (storage.alarm !== null) {
    storage.alarm = null;
    ran += 1;
    await object.alarm();
  }
  return ran;
}

beforeEach(() => {
  storage = new FakeStorage();
  requested = [];
  logs = [];
  now = Date.parse('2026-12-22T10:00:00Z');
  sources = {};
  mock.method(Date, 'now', () => now);
  mock.method(console, 'log', (line: string) => logs.push(line));
  mock.method(globalThis, 'fetch', async (url: string) => {
    requested.push(url);
    const answer = sources[url];
    return answer ? answer() : new Response('', { status: 404 });
  });
});

afterEach(() => mock.restoreAll());

describe('the Go source in the object', () => {
  const t1 = '2026-01-01T00:00:00Z';
  const t2 = '2026-02-01T00:00:00Z';
  const base = () => {
    sources[GO_INDEX] = () => new Response(goIndex(['GO-2026-0001', t1], ['GO-2026-0002', t1]));
    sources[goUrl('GO-2026-0001')] = () => new Response(goOsv('GO-2026-0001', '1.2.3'));
    sources[goUrl('GO-2026-0002')] = () => new Response(goOsv('GO-2026-0002', '1.2.4'));
  };

  it('reads the baseline one request per alarm, with notice 0', async () => {
    base();
    const object = make([goSource]);
    assert.equal(await read(object), 3);
    assert.deepEqual(requested, [GO_INDEX, goUrl('GO-2026-0001'), goUrl('GO-2026-0002')]);
    assert.deepEqual(notices('go'), [['GO-2026-0001', 0], ['GO-2026-0002', 0]]);
    assert.equal(storage.data.has('read'), false);
    assert.deepEqual(parts(), []);
    assert.match(logs.at(-1) as string, /"advisories":2,"freshAdvisories":0/);
  });

  it('requests only changed entries, numbers new ones and new fix versions, and drops removed ones', async () => {
    base();
    const object = make([goSource]);
    await read(object);
    requested = [];
    sources[GO_INDEX] = () => new Response(goIndex(['GO-2026-0001', t2], ['GO-2026-0002', t1], ['GO-2026-0003', t2]));
    sources[goUrl('GO-2026-0001')] = () => new Response(goOsv('GO-2026-0001', '1.3.0'));
    sources[goUrl('GO-2026-0003')] = () => new Response(goOsv('GO-2026-0003', '1.2.9'));
    await read(object);
    assert.deepEqual(requested, [GO_INDEX, goUrl('GO-2026-0001'), goUrl('GO-2026-0003')]);
    assert.deepEqual(notices('go'), [['GO-2026-0001', 1], ['GO-2026-0002', 0], ['GO-2026-0003', 2]]);
    assert.equal(storage.data.get('sequence'), 2);
    // A changed entry with no new fix version keeps its number.
    sources[GO_INDEX] = () => new Response(goIndex(['GO-2026-0001', '2026-03-01T00:00:00Z'], ['GO-2026-0003', t2]));
    await read(object);
    assert.deepEqual(notices('go'), [['GO-2026-0001', 1], ['GO-2026-0003', 2]]);
    assert.equal(storage.data.get('sequence'), 2);
  });

  it('reads stored data without advisories, and an advisory stored without a notice', async () => {
    base();
    const object = make([goSource]);
    await read(object);
    const old = stored('go') as LanguageData;
    storage.data.set('data:go', { ...old, advisories: undefined });
    await read(object);
    assert.equal(stored('go')?.advisories.length, 2);
    storage.data.set('data:go', { ...old, advisories: old.advisories.map((advisory) => ({ ...advisory, notice: null })) });
    await read(object);
    assert.deepEqual(notices('go'), [['GO-2026-0001', 0], ['GO-2026-0002', 0]]);
  });

  it('hands the parts of every fixed step to the plan', async () => {
    const seen: unknown[][] = [];
    const two: ReleaseSource = {
      language: 'go',
      steps: [
        { name: 'one', url: 'https://one.example/', parse: (text) => text },
        { name: 'two', url: 'https://two.example/', parse: (text) => text },
      ],
      entries: {
        plan: (planned) => {
          seen.push(planned);
          return [];
        },
        parse: () => null,
      },
      combine: () => ({ releases: [], lines: [], advisories: [] }),
    };
    sources['https://one.example/'] = () => new Response('a');
    sources['https://two.example/'] = () => new Response('b');
    await read(make([two]));
    assert.deepEqual(seen, [['a', 'b']]);
  });

  it('combines at once when nothing changed', async () => {
    base();
    const object = make([goSource]);
    await read(object);
    requested = [];
    assert.equal(await read(object), 1);
    assert.deepEqual(requested, [GO_INDEX]);
    assert.equal(stored('go')?.advisories.length, 2);
    assert.deepEqual(parts(), []);
  });

  it('keeps the previous data when one entry fails, and removes the plan and parts', async () => {
    base();
    const object = make([goSource]);
    await read(object);
    sources[GO_INDEX] = () => new Response(goIndex(['GO-2026-0001', t2], ['GO-2026-0004', t2]));
    sources[goUrl('GO-2026-0001')] = () => new Response(goOsv('GO-2026-0001', '1.3.0'));
    sources[goUrl('GO-2026-0004')] = () => new Response('no', { status: 503 });
    await read(object);
    assert.deepEqual(notices('go'), [['GO-2026-0001', 0], ['GO-2026-0002', 0]]);
    assert.deepEqual(parts(), []);
    assert.equal(storage.data.has('read'), false);
    assert.match(logs.at(-1) as string, /"reason":"releases-source-failed","language":"go","step":"entry","status":503/);
  });

  it('fails an entry with an unusable format, and a lost plan', async () => {
    base();
    sources[goUrl('GO-2026-0002')] = () => new Response('{}');
    const object = make([goSource]);
    await read(object);
    assert.equal(stored('go'), undefined);
    base();
    now += 61 * 60 * 1000;
    await object.fetch();
    storage.alarm = null;
    await object.alarm();
    await storage.delete(['part:go:plan']);
    storage.alarm = null;
    await object.alarm();
    assert.equal(stored('go'), undefined);
    assert.match(logs.at(-1) as string, /"step":"entry"/);
  });

  it('gives up after repeated storage errors and drops the plan', async () => {
    base();
    const object = make([goSource]);
    now += 61 * 60 * 1000;
    await object.fetch();
    storage.alarm = null;
    await object.alarm();
    storage.alarm = null;
    await object.alarm();
    assert.ok(storage.data.has('part:go:plan'));
    const put = storage.put.bind(storage);
    let failing = true;
    storage.put = async (entries) => {
      if (failing && 'read' in entries && Object.keys(entries).length === 1) throw new Error('boom');
      return put(entries);
    };
    for (let at = 0; at < MAX_TRIES - 1; at += 1) await assert.rejects(object.alarm());
    failing = false;
    await object.alarm();
    assert.deepEqual(parts(), []);
    assert.equal(storage.data.has('read'), false);
  });

  it('replaces an unfinished read of an hour ago with a fresh one, dropping its plan', async () => {
    base();
    const object = make([goSource]);
    now += 61 * 60 * 1000;
    await object.fetch();
    storage.alarm = null;
    await object.alarm();
    assert.ok(storage.data.has('part:go:plan'));
    now += 61 * 60 * 1000;
    await object.fetch();
    assert.deepEqual(parts(), []);
  });
});

describe('the Python source in the object', () => {
  const [s1, s2] = [sha(1), sha(2)];
  const base = () => {
    sources[TREE] = () => new Response(tree(['PSF-2026-1', s1], ['PSF-2026-2', s1]));
    sources[rawUrl('PSF-2026-1')] = () => new Response(psfOsv('PSF-2026-1', 'CVE-2026-2297'));
    sources[rawUrl('PSF-2026-2')] = () => new Response(psfOsv('PSF-2026-2'));
    sources[cveUrl('CVE-2026-2297')] = () => new Response(cveRecord('3.14.4'));
  };

  it('makes two requests for an entry with a CVE id and one without', async () => {
    base();
    const object = make([pythonSource]);
    assert.equal(await read(object), 3);
    assert.deepEqual(requested, [TREE, rawUrl('PSF-2026-1'), cveUrl('CVE-2026-2297'), rawUrl('PSF-2026-2')]);
    const [first, second] = stored('python')?.advisories as Advisory[];
    assert.deepEqual([first?.fixVersions, first?.severity, first?.notice], [['3.14.4'], 'high', 0]);
    assert.deepEqual([second?.ranges, second?.cves], [[], []]);
  });

  it('keeps the advisory with empty ranges on a 404 CVE record', async () => {
    base();
    sources[cveUrl('CVE-2026-2297')] = () => new Response('{}', { status: 404 });
    await read(make([pythonSource]));
    assert.deepEqual(stored('python')?.advisories[0]?.ranges, []);
  });

  it('numbers a changed advisory that gains a fix version', async () => {
    base();
    const object = make([pythonSource]);
    await read(object);
    requested = [];
    sources[TREE] = () => new Response(tree(['PSF-2026-1', s2], ['PSF-2026-2', s1]));
    sources[cveUrl('CVE-2026-2297')] = () => new Response(cveRecord('3.14.5'));
    await read(object);
    assert.deepEqual(requested, [TREE, rawUrl('PSF-2026-1'), cveUrl('CVE-2026-2297')]);
    assert.deepEqual(notices('python'), [['PSF-2026-1', 1], ['PSF-2026-2', 0]]);
  });

  for (const [label, answer] of [
    ['a rate-limit answer', () => new Response('limit', { status: 403 })],
    ['a truncated tree', () => new Response(JSON.stringify({ truncated: true, tree: [] }))],
  ] as const) {
    it(`keeps the previous data after ${label} on the tree`, async () => {
      base();
      const object = make([pythonSource]);
      await read(object);
      sources[TREE] = answer;
      assert.equal(await read(object), 1);
      assert.equal(stored('python')?.advisories.length, 2);
    });
  }

  it('keeps the previous data when the CVE record fails other than with 404', async () => {
    base();
    const object = make([pythonSource]);
    await read(object);
    sources[TREE] = () => new Response(tree(['PSF-2026-1', s2]));
    sources[cveUrl('CVE-2026-2297')] = () => new Response('down', { status: 500 });
    await read(object);
    assert.equal(stored('python')?.advisories.length, 2);
    assert.match(logs.at(-1) as string, /"step":"cve","status":500/);
    sources[cveUrl('CVE-2026-2297')] = () => new Response('not json');
    await read(object);
    assert.match(logs.at(-1) as string, /"step":"cve","status":200/);
  });

  it('reads Node data stored without advisories as empty', async () => {
    base();
    storage.data.set('data:python', { language: 'python', readAt: '', releases: [], lines: [] });
    await read(make([pythonSource]));
    assert.deepEqual(notices('python'), [['PSF-2026-1', 1], ['PSF-2026-2', 2]]);
  });
});
