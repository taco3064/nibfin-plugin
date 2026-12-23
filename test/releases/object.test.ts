import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { MAX_TRIES, type JobStorage } from '../../src/filing/job.ts';
import { LanguageReleases } from '../../src/releases/object.ts';
import type { LanguageData, ReleaseSource, SourceStep } from '../../src/releases/source.ts';
import { javaSource } from '../../src/releases/java.ts';
import { nodeSource } from '../../src/releases/node.ts';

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

const [{ url: INDEX }, { url: SCHEDULE }] = nodeSource.steps as unknown as [{ url: string }, { url: string }];
const OTHER = 'https://other.example/data.json';

const stable = (version: string, security = false) => ({ version: `v${version}`, date: '2026-01-02', security });
const indexText = (...versions: Array<[string, boolean]>) => JSON.stringify(versions.map(([v, s]) => stable(v, s)));
const SCHEDULE_TEXT = JSON.stringify({ v24: { end: '2028-04-30' }, v22: { end: '2027-04-30' } });

let storage: FakeStorage;
let sources: Record<string, () => Response | Promise<Response>>;
let requested: string[];
let logs: string[];
let now: number;

const second = (): ReleaseSource => ({
  language: 'node',
  steps: [{ name: 'only', url: OTHER, parse: (text) => (text === 'bad' ? null : text) }],
  combine: ([text]) => (text === 'nocombine' ? null : { releases: [], lines: [{ line: String(text), end: null }], advisories: [] }),
});

const make = (list: readonly ReleaseSource[] = [nodeSource]) => new LanguageReleases({ storage }, {}, list, []);
const poke = (object: LanguageReleases) => object.fetch();
const data = () => storage.data.get('data:node') as LanguageData | undefined;
const reasons = () => logs.map((line) => (JSON.parse(line) as { reason: string }).reason);

/** Runs alarms until no alarm is left; returns how many ran. */
async function drain(object: LanguageReleases): Promise<number> {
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
  sources = {
    [INDEX]: () => new Response(indexText(['24.1.0', true], ['24.2.0', false], ['22.5.0', false])),
    [SCHEDULE]: () => new Response(SCHEDULE_TEXT),
    [OTHER]: () => new Response('x'),
  };
  mock.method(Date, 'now', () => now);
  mock.method(console, 'log', (line: string) => logs.push(line));
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requested.push(url);
    assert.equal((init.headers as Record<string, string>)['User-Agent'], 'nibfin-plus');
    return (sources[url] as () => Response)();
  });
});

afterEach(() => mock.restoreAll());

describe('the release object', () => {
  it('reads once, one request per alarm, and the first read is a baseline', async () => {
    const object = make();
    assert.equal((await poke(object)).status, 202);
    assert.deepEqual(requested, []);
    storage.alarm = null;
    await object.alarm();
    assert.deepEqual(requested, [INDEX]);
    assert.notEqual(storage.alarm, null);
    storage.alarm = null;
    await object.alarm();
    assert.deepEqual(requested, [INDEX, SCHEDULE]);
    assert.equal(storage.alarm, null);
    assert.equal(storage.data.has('read'), false);
    assert.deepEqual([...storage.data.keys()].filter((key) => key.startsWith('part:')), []);
    assert.deepEqual(data()?.releases.map(({ version, notice }) => [version, notice]), [['24.1.0', 0], ['24.2.0', null], ['22.5.0', null]]);
    assert.deepEqual(data()?.lines, [{ line: '24', end: '2028-04-30' }, { line: '22', end: '2027-04-30' }]);
    assert.deepEqual(reasons(), ['releases-read-started', 'releases-language-read']);
  });

  it('does not read again within the hour, and reads at the first poke after it', async () => {
    const object = make();
    await poke(object);
    await drain(object);
    now += 59 * 60 * 1000;
    await poke(object);
    assert.equal(storage.alarm, null);
    now += 2 * 60 * 1000;
    await poke(object);
    assert.notEqual(storage.alarm, null);
    assert.equal(await drain(object), 2);
  });

  it('answers the highest number alone at /sequence, 0 when none is stored', async () => {
    const object = make();
    const read = async () => (await (await object.fetch(new Request('https://releases.internal/sequence', { method: 'GET' }))).json()) as { sequence: number };
    assert.deepEqual(await read(), { sequence: 0 });
    storage.data.set('sequence', 7);
    assert.deepEqual(await read(), { sequence: 7 });
  });

  it('numbers security releases not seen before and keeps the old numbers', async () => {
    const object = make();
    await poke(object);
    await drain(object);
    now += 61 * 60 * 1000;
    sources[INDEX] = () => new Response(indexText(['24.3.0', true], ['24.1.0', true], ['22.6.0', true], ['22.5.0', false]));
    await poke(object);
    await drain(object);
    assert.deepEqual(data()?.releases.map(({ version, notice }) => [version, notice]), [['24.3.0', 1], ['24.1.0', 0], ['22.6.0', 2]]);
    assert.equal(storage.data.get('sequence'), 2);
    assert.match(logs.at(-1) as string, /"fresh":2/);
    now += 61 * 60 * 1000;
    await poke(object);
    await drain(object);
    assert.equal(storage.data.get('sequence'), 2);
  });

  const failures: Array<[string, () => Response | Promise<Response>]> = [
    ['an error status', () => new Response('no', { status: 503 })],
    ['a network error', () => { throw new Error('down'); }],
    ['an unusable format', () => new Response('{}')],
    ['a body over the cap', () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(5 * 1024 * 1024));
        controller.enqueue(new Uint8Array(4 * 1024 * 1024));
        controller.close();
      },
    }))],
  ];
  for (const [label, failure] of failures) {
    for (const [name, url] of [['index', INDEX], ['schedule', SCHEDULE]] as const) {
      it(`keeps the previous data when the ${name} step has ${label}, and the read counts`, async () => {
        const object = make();
        await poke(object);
        await drain(object);
        const before = data();
        const sequence = storage.data.get('sequence');
        now += 61 * 60 * 1000;
        sources[url] = failure;
        sources[INDEX] ??= failure;
        await poke(object);
        await drain(object);
        assert.deepEqual(data(), before);
        assert.equal(storage.data.get('sequence'), sequence);
        assert.equal(storage.data.has('read'), false);
        assert.deepEqual([...storage.data.keys()].filter((key) => key.startsWith('part:')), []);
        assert.equal(reasons().filter((reason) => reason === 'releases-source-failed').length, 1);
        assert.equal(storage.data.get('checked'), new Date(now).toISOString());
        const lines = logs.filter((line) => line.includes('source-failed')).join('');
        assert.doesNotMatch(lines, /down/);
      });
    }
  }

  it('records a timeout as a failed step', async () => {
    sources[INDEX] = () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    const object = make();
    await poke(object);
    await drain(object);
    assert.equal(data(), undefined);
    assert.match(logs.at(-1) as string, /"status":0/);
  });

  it('resumes a read that has no alarm on the next poke, but not while a step runs', async () => {
    const object = make();
    await poke(object);
    storage.alarm = null;
    now += 1000;
    await poke(object);
    assert.notEqual(storage.alarm, null);
    storage.alarm = null;
    let release!: () => void;
    sources[INDEX] = () => new Promise((resolve) => {
      release = () => resolve(new Response(indexText(['24.1.0', true])));
    });
    const running = object.alarm();
    await new Promise((resolve) => setImmediate(resolve));
    await poke(object);
    assert.equal(storage.alarm, null);
    release();
    await running;
  });

  it('replaces a read stuck for an hour with a fresh one', async () => {
    const object = make();
    await poke(object);
    await storage.put({ 'part:node:0': { stale: true } });
    storage.alarm = null;
    now += 61 * 60 * 1000;
    await poke(object);
    assert.equal(storage.data.has('part:node:0'), false);
    assert.equal((storage.data.get('read') as { startedAt: string }).startedAt, new Date(now).toISOString());
    assert.notEqual(storage.alarm, null);
  });

  it('ignores an alarm with no read', async () => {
    await make().alarm();
    assert.deepEqual(requested, []);
  });

  it('gives up a read cut off too often, and keeps the data', async () => {
    const object = make();
    await poke(object);
    await drain(object);
    const before = data();
    now += 61 * 60 * 1000;
    await poke(object);
    await storage.put({ 'part:node:0': { x: 1 }, 'read': { ...(storage.data.get('read') as object), tries: MAX_TRIES } });
    await object.alarm();
    assert.equal(storage.data.has('read'), false);
    assert.equal(storage.data.has('part:node:0'), false);
    assert.deepEqual(data(), before);
    assert.equal(reasons().at(-1), 'releases-read-given-up');
  });

  it('throws an unexpected error again, and gives up on the last try', async () => {
    const object = make();
    await poke(object);
    const put = storage.put.bind(storage);
    storage.put = async (entries) => {
      if ('part:node:0' in entries) throw new Error('storage');
      return put(entries);
    };
    await assert.rejects(object.alarm(), /storage/);
    assert.equal((storage.data.get('read') as { tries: number }).tries, 1);
    await put({ read: { ...(storage.data.get('read') as object), tries: MAX_TRIES - 1 } });
    await object.alarm();
    assert.equal(storage.data.has('read'), false);
    assert.equal(reasons().at(-1), 'releases-read-given-up');
  });

  it('goes on to the next source, and keeps that source parsing separate', async () => {
    const object = make([second(), { ...second(), steps: [{ ...(second().steps[0] as SourceStep), name: 'b' }] }]);
    await poke(object);
    assert.equal(await drain(object), 2);
    assert.equal(data()?.lines[0]?.line, 'x');
  });

  it('survives a failure of the first of two sources', async () => {
    sources[OTHER] = () => new Response('bad');
    const object = make([second(), second()]);
    await poke(object);
    assert.equal(await drain(object), 2);
    assert.equal(reasons().filter((reason) => reason === 'releases-source-failed').length, 2);
  });

  it('fails a source whose parts do not combine', async () => {
    sources[OTHER] = () => new Response('nocombine');
    const object = make([second()]);
    await poke(object);
    await drain(object);
    assert.equal(data(), undefined);
    assert.equal(reasons().includes('releases-source-failed'), true);
  });

  describe('a source with follow-up steps', () => {
    const FIRST = 'https://first.example/index';
    const url = (name: string) => `https://first.example/${name}`;
    let planned: Array<[unknown, number]>;
    const withFollowUps = (language: 'dotnet' | 'php' = 'dotnet'): ReleaseSource => ({
      language,
      steps: [{ name: 'first', url: FIRST, parse: (text) => (text === 'bad' ? null : text.split(',')) }],
      followUps(first, startedAt) {
        planned.push([first, startedAt]);
        return (first as string[]).filter(Boolean).map((name) => ({ name, url: url(name), parse: (text: string) => (text === 'bad' ? null : text) }));
      },
      combine: ([first, ...rest]) => ({
        releases: (rest as string[]).map((version) => ({ version, line: 'x', date: '2026-01-02', security: true, fixVersions: [version], announcement: null, cves: [], severity: null, notice: null })),
        lines: (first as string[]).map((line) => ({ line, end: null })),
        advisories: [],
      }),
    });
    const stored = (language: string) => storage.data.get(`data:${language}`) as LanguageData | undefined;

    beforeEach(() => {
      planned = [];
      sources[FIRST] = () => new Response('a,b');
      sources[url('a')] = () => new Response('1.0.1');
      sources[url('b')] = () => new Response('2.0.1');
    });

    it('makes one request per alarm across the follow-ups, and the first read is a baseline', async () => {
      const object = make([withFollowUps()]);
      await poke(object);
      assert.equal(await drain(object), 3);
      assert.deepEqual(requested, [FIRST, url('a'), url('b')]);
      assert.deepEqual(stored('dotnet')?.releases.map(({ version, notice }) => [version, notice]), [['1.0.1', 0], ['2.0.1', 0]]);
      assert.equal(storage.data.has('read'), false);
      assert.deepEqual([...storage.data.keys()].filter((key) => key.startsWith('part:')), []);
      assert.ok(planned.every(([first, at]) => (first as string[]).join() === 'a,b' && at === now));
    });

    it('finishes at the first step when the follow-up list is empty', async () => {
      sources[FIRST] = () => new Response('');
      const object = make([withFollowUps()]);
      await poke(object);
      assert.equal(await drain(object), 1);
      assert.deepEqual(stored('dotnet')?.releases, []);
    });

    it('keeps the previous data when a follow-up fails, and the other languages still go on', async () => {
      const object = make([withFollowUps(), nodeSource]);
      await poke(object);
      await drain(object);
      const before = stored('dotnet');
      now += 61 * 60 * 1000;
      sources[url('b')] = () => new Response('bad');
      sources[url('a')] = () => new Response('1.0.2');
      await poke(object);
      await drain(object);
      assert.deepEqual(stored('dotnet'), before);
      assert.equal(reasons().filter((reason) => reason === 'releases-source-failed').length, 1);
      assert.match(logs.filter((line) => line.includes('source-failed'))[0] as string, /"step":"b"/);
      assert.deepEqual(storage.data.get('sequence'), 0);
    });

    it('plans the redo of a follow-up step from the stored first part and the read start', async () => {
      const object = make([withFollowUps()]);
      await poke(object);
      storage.alarm = null;
      await object.alarm();
      storage.alarm = null;
      await object.alarm();
      assert.deepEqual(requested, [FIRST, url('a')]);
      // The alarm of the last step is lost after its request; the redo asks for the same step again.
      requested.length = 0;
      now += 5000;
      storage.alarm = null;
      sources[url('b')] = () => {
        throw new Error('cut off');
      };
      await object.alarm();
      assert.equal(stored('dotnet'), undefined);
      assert.deepEqual(requested, [url('b')]);
      assert.deepEqual(planned.at(-1), [['a', 'b'], Date.parse((storage.data.get('read') as { startedAt: string } | undefined)?.startedAt ?? new Date(now - 5000).toISOString())]);
    });

    it('numbers only new security releases of a language read before, and leaves the numbers of the others', async () => {
      const object = make([nodeSource, withFollowUps(), withFollowUps('php')]);
      await poke(object);
      await drain(object);
      const node = data();
      now += 61 * 60 * 1000;
      sources[url('b')] = () => new Response('2.0.2');
      await poke(object);
      await drain(object);
      assert.deepEqual(stored('dotnet')?.releases.map(({ version, notice }) => [version, notice]), [['1.0.1', 0], ['2.0.2', 1]]);
      assert.deepEqual(stored('php')?.releases.map(({ version, notice }) => [version, notice]), [['1.0.1', 0], ['2.0.2', 2]]);
      assert.deepEqual(data()?.releases, node?.releases);
    });
  });
});

describe('the release object with Java', () => {
  const JAVA = 'https://openjdk.org/groups/vulnerability/advisories/';
  const fixture = (name: string) => readFileSync(new URL(`./fixtures/java/${name}.html`, import.meta.url), 'utf8');
  const javaData = () => storage.data.get('data:java') as LanguageData | undefined;
  const latest = ['2026-11-17', '2026-10-24', '2026-10-21', '2026-10-20', '2026-08-18', '2026-07-21', '2026-04-21', '2026-01-20'];

  beforeEach(() => {
    sources[JAVA] = () => new Response(fixture('index'));
    for (const date of latest) sources[JAVA + date] = () => new Response(fixture(date === '2026-11-17' ? 'advisory-2026-11-17' : 'advisory-none'));
  });

  it('reads Node.js and then Java, one request per alarm', async () => {
    const object = make([nodeSource, javaSource]);
    await poke(object);
    assert.equal(await drain(object), 11);
    assert.equal(requested.length, 11);
    assert.equal(requested[2], JAVA);
    assert.deepEqual(requested.slice(3), latest.map((date) => JAVA + date));
    assert.deepEqual(javaData()?.releases.map(({ version, notice }) => [version, notice]).slice(0, 2), [['2026-11-17:8', 0], ['2026-11-17:11', 0]]);
  });

  it('keeps the previous Java data when a page cannot be parsed, and numbers new advisories later', async () => {
    const object = make([javaSource]);
    await poke(object);
    await drain(object);
    const before = structuredClone(javaData());
    now += 61 * 60 * 1000;
    sources[JAVA + latest[3]] = () => new Response('<html>changed</html>');
    await poke(object);
    await drain(object);
    assert.deepEqual(javaData(), before);
    const failed = logs.map((line) => JSON.parse(line) as Record<string, unknown>).find(({ reason }) => reason === 'releases-source-failed');
    assert.deepEqual(failed, { reason: 'releases-source-failed', language: 'java', step: 'advisory-4', status: 200 });
    now += 61 * 60 * 1000;
    sources[JAVA + latest[3]] = () => new Response(fixture('advisory-none'));
    sources[JAVA] = () => new Response(fixture('index').replace('<li><a href="2026-01-20">', '<li><a href="2026-12-01">'));
    sources[JAVA + '2026-12-01'] = () => new Response(fixture('advisory-2019-04-16'));
    await poke(object);
    await drain(object);
    const notices = new Map(javaData()?.releases.map(({ version, notice }) => [version, notice]));
    assert.deepEqual([...notices].slice(0, 4), [['2026-12-01:7', 1], ['2026-12-01:8', 2], ['2026-12-01:11', 3], ['2026-12-01:12', 4]]);
    assert.equal(notices.get('2026-11-17:8'), 0);
    assert.equal(storage.data.get('sequence'), 4);
  });
});
