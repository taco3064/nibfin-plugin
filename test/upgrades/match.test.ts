import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { Match, repo } from '../languages/match-helpers.ts';

let world: Match;

beforeEach(() => {
  mock.restoreAll();
  world = new Match('language-upgrade');
});

test('the match reads the upgrade sequence, wakes only the repositories with the function on, and logs under its own prefix', async () => {
  world.installations = [{ id: 1, repos: [repo(10), repo(11)] }];
  await world.enable(1, repo(10));
  await world.poke();
  await world.drain();
  assert.deepEqual(world.paths, ['/upgrades']);
  assert.deepEqual(world.wakes.map(({ installation, ids }) => [installation, ids]), [[1, [10]]]);
  assert.equal(world.get('matched'), 1);
  assert.ok(world.reasons().includes('upgrade-matching-started'));
  assert.ok(world.reasons().includes('upgrade-matching-finished'));
  assert.ok(!world.reasons().some((reason) => reason.startsWith('matching-')));
});

test('a repository with only Language security updates on is not woken, and a failed wake is retried at the next poke', async () => {
  const other = new Match('language');
  other.installations = [{ id: 1, repos: [repo(10)] }];
  await other.enable(1, repo(10));
  world.installations = other.installations;
  world.objects.storage(1).data.set('repo:10', other.objects.storage(1).data.get('repo:10'));
  await world.poke();
  await world.drain();
  assert.deepEqual(world.wakes, []);

  world.sequence = 2;
  await world.enable(1, repo(10));
  world.failingWakes.add(1);
  await world.poke();
  await world.drain();
  assert.equal(world.get('matched'), 1);
  world.failingWakes.clear();
  await world.poke();
  await world.drain();
  assert.deepEqual(world.wakes.map(({ ids }) => ids), [[10]]);
  assert.equal(world.get('matched'), 2);
});

test('a pending check is reported to the match and asked for again at the next poke', async () => {
  world.installations = [{ id: 1, repos: [repo(10)] }];
  world.sequence = 0;
  await world.pending(1, [10]);
  assert.deepEqual(world.keys('pending:'), ['pending:1:10']);
  await world.poke();
  await world.drain();
  assert.deepEqual(world.wakes.map(({ installation, ids }) => [installation, ids]), [[1, []]]);
  assert.deepEqual(world.keys('pending:'), []);
});
