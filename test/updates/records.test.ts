import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { finishRemoval, putSection, recordUpdates, turnOff, updatesFiled, updatesGate } from '../../src/settings/store.ts';
import { REPO, SET_AT, SETTER, World } from './helpers.ts';

let world: World;
const repository = { id: 10, fullName: REPO };

beforeEach(() => {
  world = new World();
});

test('a request is recorded only while the function is on', async () => {
  const store = world.objects.store();
  assert.equal(await recordUpdates(1, store, 10, 3), 'off');
  assert.equal(await updatesFiled(1, store, 10), null);
  await world.enable();
  assert.equal(await recordUpdates(1, store, 10, 3), 'recorded');
  assert.equal((await updatesFiled(1, store, 10))?.number, 3);
  await putSection(1, store, repository, 'updates', { off: true, setBy: SETTER, setAt: SET_AT });
  assert.equal(await recordUpdates(1, store, 10, 4), 'off');
  // Turning the function off keeps the time of the last request.
  assert.equal((await updatesFiled(1, store, 10))?.number, 3);
});

test('the lost gate is written and cleared only while the choice is the one it was found for', async () => {
  const store = world.objects.store();
  assert.equal(await updatesGate(1, store, 10, SET_AT, ['filing']), 'changed');
  await world.enable();
  assert.equal(await updatesGate(1, store, 10, 'older', ['filing']), 'changed');
  assert.equal(world.section().gateLost, undefined);
  assert.equal(await updatesGate(1, store, 10, SET_AT, ['filing']), 'written');
  assert.deepEqual(world.section().gateLost?.missing, ['filing']);
  assert.equal(await updatesGate(1, store, 10, SET_AT, null), 'written');
  assert.equal(world.section().gateLost, undefined);
  await putSection(1, store, repository, 'updates', { off: true, setBy: SETTER, setAt: SET_AT });
  assert.equal(await updatesGate(1, store, 10, SET_AT, ['filing']), 'changed');
});

test('removal deletes the record, and a turn-off of another function leaves it', async () => {
  const store = world.objects.store();
  await world.enable();
  await recordUpdates(1, store, 10, 3);
  world.objects.storage(1).data.set('updates-filed:11', { at: SET_AT, number: 1 });
  await turnOff(1, store, repository, 'codeql', SETTER);
  assert.equal(world.objects.keys(1).filter((key) => key.startsWith('updates-filed')).length, 2);
  await finishRemoval(1, store, [10], []);
  assert.deepEqual(world.objects.keys(1).filter((key) => key.startsWith('updates-filed')), ['updates-filed:11']);
  await finishRemoval(1, store, 'all', []);
  assert.deepEqual(world.objects.keys(1), []);
});
