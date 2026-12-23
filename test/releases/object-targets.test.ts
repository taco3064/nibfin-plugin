import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type { JobStorage } from '../../src/filing/job.ts';
import { LanguageReleases } from '../../src/releases/object.ts';
import type { ReleaseSource } from '../../src/releases/source.ts';
import type { TargetSource } from '../../src/releases/target-sources.ts';
import type { UpgradeData } from '../../src/releases/targets.ts';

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

const SECURITY = 'https://security.example/data';
const A = 'https://target.example/a';
const B = 'https://target.example/b';

const security: ReleaseSource = {
  language: 'node',
  steps: [{ name: 'only', url: SECURITY, parse: (text) => text }],
  combine: ([text]) => ({ releases: [], lines: [{ line: String(text), end: null }], advisories: [] }),
};
const target = (language: TargetSource['language'], url: string): TargetSource => ({
  language,
  url,
  parse: (text) => (text === 'bad' ? null : { candidates: [text], support: [{ line: text, end: null }] }),
});

let storage: FakeStorage;
let answers: Record<string, () => Response>;
let requested: string[];
let logs: string[];
let now: number;

const reasons = () => logs.map((line) => (JSON.parse(line) as { reason: string }).reason);
const get = async (object: LanguageReleases, path: string) => (await (await object.fetch(new Request(`https://releases.internal${path}`, { method: 'GET' }))).json()) as { sequence: number; languages: UpgradeData[] };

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
  now = Date.parse('2026-12-23T10:00:00Z');
  answers = { [SECURITY]: () => new Response('24'), [A]: () => new Response('1.1'), [B]: () => new Response('2') };
  mock.method(Date, 'now', () => now);
  mock.method(console, 'log', (line: string) => logs.push(line));
  mock.method(globalThis, 'fetch', async (url: string) => {
    requested.push(url);
    return (answers[url] as () => Response)();
  });
});

afterEach(() => mock.restoreAll());

describe('the target phase of the release object', () => {
  it('runs after the security sources, one request per alarm, and numbers the targets', async () => {
    const object = new LanguageReleases({ storage }, {}, [security], [target('go', A), target('java', B)]);
    await object.fetch();
    assert.equal(await drain(object), 3);
    assert.deepEqual(requested, [SECURITY, A, B]);
    assert.equal(storage.data.has('read'), false);
    assert.equal(storage.data.get('sequence'), 0);
    assert.equal(storage.data.get('upgrade-sequence'), 2);
    const { sequence, languages } = await get(object, '/upgrades');
    assert.equal(sequence, 2);
    assert.deepEqual(languages.map(({ language, targets }) => [language, targets[0]?.line, targets[0]?.notice]), [['go', '1.1', 1], ['java', '2', 2]]);
    assert.deepEqual(reasons(), ['releases-read-started', 'releases-language-read', 'releases-target-read', 'releases-target-read']);
    assert.deepEqual(await get(object, '/sequence'), { sequence: 0 });
    assert.equal(((await get(object, '/')) as unknown as { languages: Array<{ language: string }> }).languages[0]?.language, 'node');
  });

  it('keeps the record and the security data when a target source fails, and moves on', async () => {
    const object = new LanguageReleases({ storage }, {}, [security], [target('go', A), target('java', B)]);
    await object.fetch();
    await drain(object);
    const before = structuredClone([...storage.data]);
    now += 2 * 60 * 60 * 1000;
    answers[A] = () => new Response('bad');
    answers[B] = () => new Response('x', { status: 500 });
    await object.fetch();
    assert.equal(await drain(object), 3);
    assert.equal(logs.filter((line) => line.includes('releases-target-failed')).length, 2);
    const lines = (key: string) => (storage.data.get(key) as { lines?: unknown } | undefined)?.lines;
    assert.deepEqual(lines('data:node'), (before.find(([name]) => name === 'data:node')?.[1] as { lines: unknown }).lines);
    for (const key of ['sequence', 'upgrade:go', 'upgrade:java', 'upgrade-sequence']) assert.deepEqual(storage.data.get(key), before.find(([name]) => name === key)?.[1]);
    assert.deepEqual([...storage.data.keys()].filter((key) => key.startsWith('part:')), []);
    assert.equal(logs.some((line) => line.includes('error')), false);
  });

  it('writes nothing for a target that has never answered, and still reads the next one', async () => {
    answers[A] = () => new Response('bad');
    const object = new LanguageReleases({ storage }, {}, [security], [target('go', A), target('java', B)]);
    await object.fetch();
    await drain(object);
    assert.deepEqual((await get(object, '/upgrades')).languages.map(({ language }) => language), ['java']);
    assert.equal(storage.data.get('upgrade-sequence'), 1);
  });

  it('commits the record, the number and the cursor together, so a retry does not number twice', async () => {
    const object = new LanguageReleases({ storage }, {}, [], [target('go', A)]);
    await object.fetch();
    storage.alarm = null;
    await object.alarm();
    assert.equal(storage.data.get('upgrade-sequence'), 1);
    assert.equal(storage.data.has('read'), false);
    await object.alarm();
    assert.equal(storage.data.get('upgrade-sequence'), 1);
  });

  it('continues a read that was in progress before the target phase existed', async () => {
    const object = new LanguageReleases({ storage }, {}, [security], [target('go', A)]);
    storage.data.set('read', { startedAt: new Date(now).toISOString(), source: 0, step: 0, tries: 0 });
    storage.alarm = now;
    await drain(object);
    assert.equal(storage.data.get('upgrade-sequence'), 1);
  });

  it('logs no target for a source whose answer names no candidate', async () => {
    const none: TargetSource = { language: 'go', url: A, parse: () => ({ candidates: [], support: [] }) };
    const object = new LanguageReleases({ storage }, {}, [], [none]);
    await object.fetch();
    await drain(object);
    assert.deepEqual(JSON.parse(logs.at(-1) as string), { reason: 'releases-target-read', language: 'go', target: null, numbered: 0 });
  });

  it('answers /upgrades with sequence 0 and no languages before any read', async () => {
    assert.deepEqual(await get(new LanguageReleases({ storage }, {}, [], [target('go', A)]), '/upgrades'), { sequence: 0, languages: [] });
  });
});
