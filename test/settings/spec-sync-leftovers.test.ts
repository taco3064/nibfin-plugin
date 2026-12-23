/*
 * What the removed Specification sync left in an installation's object is deleted the first time
 * the object is used, by any command or by its alarm, and nothing else is touched.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { PlusInstallation, repositoryKey } from '../../src/settings/store.ts';
import { MemoryStorage } from './fake.ts';

class CountingStorage extends MemoryStorage {
  writes = 0;
  failNext = false;

  override async put(entries: Record<string, unknown>) {
    this.writes += 1;
    await super.put(entries);
  }

  override async delete(keys: string[]) {
    this.writes += 1;
    return super.delete(keys);
  }

  override async list<T>(options: { prefix: string }) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('storage failed');
    }
    return super.list<T>(options);
  }
}

const setBy = { id: 5, login: 'alice' };
const setAt = '2026-12-10T00:00:00.000Z';
const notion = { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt };
const kept = { setBy, setAt };
const ref = (repositoryId: number) => ({ installationId: 1, repositoryId, fullName: `Acme/${repositoryId}` });
const mapping = (name: string) => ({ function: name, source: ref(10), target: ref(11), setBy, setAt });

let storage: CountingStorage;
let object: PlusInstallation;
beforeEach(() => {
  storage = new CountingStorage();
  object = new PlusInstallation({ storage });
});

const read = () => object.fetch(new Request('https://plus-installation/', {
  method: 'POST',
  body: JSON.stringify({ command: 'get-repositories', ids: [10] }),
}));

function seed() {
  storage.data.set('notion-auth:ws:bot:5', { accessToken: 'secret' });
  storage.data.set('paused:proposal:10', 6);
  storage.data.set('paused:codeql:10', 6);
  storage.data.set('mapping:notion:10', mapping('notion'));
  storage.data.set('mapping:proposal:10', mapping('proposal'));
  storage.data.set('mapping:retest:10', mapping('retest'));
  storage.data.set(repositoryKey(10), { fullName: 'Acme/one', sections: { notion, proposal: kept, codeql: kept } });
  storage.data.set(repositoryKey(11), { fullName: 'Acme/two', sections: { notion } });
  storage.data.set(repositoryKey(12), { fullName: 'Acme/three', sections: { proposal: kept } });
  storage.data.set(repositoryKey(13), { fullName: 'Acme/four', sections: { filing: kept } });
  storage.data.set('owner:10', { id: 5, login: 'alice' });
}

const expected = () => [
  'mapping:retest:10',
  'owner:10',
  'paused:codeql:10',
  'repo:10',
  'repo:13',
];

test('the first command deletes the leftovers and keeps everything else', async () => {
  seed();
  assert.equal((await read()).status, 200);
  assert.deepEqual([...storage.data.keys()].sort(), expected());
  assert.deepEqual(storage.data.get('repo:10'), { fullName: 'Acme/one', sections: { codeql: kept } });
  assert.deepEqual(storage.data.get('repo:13'), { fullName: 'Acme/four', sections: { filing: kept } });
});

test('the alarm cleans the object too, before it does its own work', async () => {
  seed();
  await object.alarm();
  assert.deepEqual([...storage.data.keys()].sort(), expected());
});

test('nothing is written when nothing is found', async () => {
  storage.data.set(repositoryKey(13), { fullName: 'Acme/four', sections: { filing: kept } });
  storage.data.set('owner:10', { id: 5, login: 'alice' });
  await read();
  assert.equal(storage.writes, 0);
});

test('the pass runs once per object, also when the first calls overlap', async () => {
  seed();
  await Promise.all([read(), read()]);
  const writes = storage.writes;
  assert.ok(writes > 0);
  // Data that appears later is not the pass's business: the object has been cleaned.
  storage.data.set('notion-auth:ws:bot:6', { accessToken: 'late' });
  await read();
  assert.equal(storage.writes, writes);
  assert.ok(storage.data.has('notion-auth:ws:bot:6'));
});

test('many leftovers are deleted and rewritten in batches', async () => {
  for (let id = 100; id < 400; id += 1) {
    storage.data.set(repositoryKey(id), { fullName: `Acme/${id}`, sections: id % 2 ? { notion } : { notion, codeql: kept } });
  }
  await read();
  const left = [...storage.data.keys()];
  assert.equal(left.length, 150);
  assert.deepEqual(storage.data.get('repo:100'), { fullName: 'Acme/100', sections: { codeql: kept } });
});

test('a failing storage call fails the command, and the next call tries again', async () => {
  seed();
  storage.failNext = true;
  await assert.rejects(read(), /storage failed/);
  assert.ok(storage.data.has('notion-auth:ws:bot:5'));
  assert.equal((await read()).status, 200);
  assert.deepEqual([...storage.data.keys()].sort(), expected());
});
