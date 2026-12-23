/*
 * A repository of a personal account with no recorded owner and no saved choice is checked for the
 * account's owner (R13.18); an organization's is not, until an admin confirms.
 */
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { recordOwner, recordLanguage, turnOff } from '../../src/settings/store.ts';
import { Match, repo } from './match-helpers.ts';
import { REPO, SETTER, World } from './helpers.ts';

const ALICE = { id: 5, login: 'alice' };
const personal = { id: 5, login: 'alice', type: 'User' };
const organization = { id: 9, login: 'Acme', type: 'Organization' };

let world: World;

beforeEach(() => {
  mock.restoreAll();
  world = new World();
  world.files.set('.nvmrc', 'v24.1.0\n');
});

const requests = () => world.requests();

test('a match wakes a repository of a personal account with the account, and not one of an organization', async () => {
  const match = new Match();
  match.installations = [{
    id: 1,
    repos: [{ ...repo(1), owner: personal }, { ...repo(2), owner: organization }, { ...repo(3), owner: { id: 7, login: 'bot', type: 'Bot' } }, repo(4)],
  }];
  await match.poke();
  await match.drain();
  assert.deepEqual(match.wakes.map(({ ids }) => ids), [[1]]);
  assert.deepEqual((match.wakes[0]?.body as { repositories: unknown[] }).repositories, [{ id: 1, fullName: 'Acme/r1', account: ALICE }]);
  assert.ok(!JSON.stringify([...match.storage.data]).includes('alice'));
});

test('a job woken with the account files the request assigned to it and records the releases', async () => {
  assert.equal((await world.wake([{ id: 10, fullName: REPO, account: ALICE }])).status, 202);
  await world.run();
  assert.equal(requests().length, 1);
  assert.deepEqual(requests()[0]?.assignees, ['alice']);
  assert.ok(world.recordKeys().length > 0);
  const writes = world.gate.writes.length;
  await world.wake([{ id: 10, fullName: REPO, account: ALICE }]);
  await world.run();
  assert.equal(world.gate.writes.length, writes);
});

test('a job woken without a usable account, or with a null one, files nothing', async () => {
  for (const account of [null, { id: -1, login: 'x' }, { id: 5, login: '' }, 'alice']) {
    await world.wake([{ id: 10, fullName: REPO, account }]);
    await world.run();
  }
  assert.equal(requests().length, 0);
  assert.deepEqual(world.recordKeys(), []);
});

test('a saved off choice and a recorded owner come before the account', async () => {
  await world.enable();
  await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language', SETTER);
  await world.wake([{ id: 10, fullName: REPO, account: { id: 6, login: 'carol' } }]);
  await world.run();
  assert.equal(requests().length, 0);

  const other = new World();
  other.files.set('.nvmrc', 'v24.1.0\n');
  await recordOwner(1, other.objects.store(), SETTER, [10]);
  await other.wake([{ id: 10, fullName: REPO, account: null }]);
  await other.run();
  assert.deepEqual(other.requests()[0]?.assignees, ['alice']);
});

test('recording a filed release answers recorded with the account and off without it', async () => {
  const store = world.objects.store();
  const releases = [{ language: 'node', version: '24.5.0' }];
  assert.equal(await recordLanguage(1, store, 10, releases, 3), 'off');
  assert.equal(await recordLanguage(1, store, 10, releases, 3, 'request', undefined, ALICE), 'recorded');
});

test('a later wake without an account keeps the queued account', async () => {
  await world.wake([{ id: 10, fullName: REPO, account: ALICE }]);
  await world.wake([{ id: 10, fullName: REPO }]);
  assert.deepEqual((world.storage.data.get('queue:10') as { account?: unknown }).account, ALICE);
  await world.run();
  assert.equal(requests().length, 1);
});
