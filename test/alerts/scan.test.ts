/* What an event of a repository does for the reads of open alerts that are due. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pokeAlertScans } from '../../src/alerts/scan.ts';
import { World } from './helpers.ts';

const REPO = { id: 10, full_name: 'Acme/one' };

function setup() {
  const world = new World('dependabot');
  const pending: Promise<unknown>[] = [];
  const poke = async (payload: unknown, env = world.env) => {
    pokeAlertScans(env, { waitUntil: (promise) => void pending.push(promise) }, payload);
    await Promise.all(pending.splice(0));
  };
  return { world, poke };
}

const inputs = (world: World) => [...world.jobs.storages.values()].map((storage) => (storage.data.get('job') as { input: object }).input);

test('a due read wakes its job with the name from the event, or else the stored one', async () => {
  const { world, poke } = setup();
  await world.enable(10, true);
  await poke({ installation: { id: 1 }, repository: { ...REPO, owner: { id: 5, login: 'alice', type: 'User' } } });
  // The personal account makes the other function due too, as it is on without a record.
  const account = { id: 5, login: 'alice' };
  assert.deepEqual(inputs(world), ['codeql', 'dependabot'].map((name) => ({ function: name, installationId: 1, repositoryId: 10, fullName: 'Acme/one', account })));
  world.jobs.storages.clear();
  await poke({ installation: { id: 1 }, repository: { id: 10 } });
  assert.deepEqual(inputs(world), [{ function: 'dependabot', installationId: 1, repositoryId: 10, fullName: 'Acme/one', account: null }]);
});

test('an event that names no repository or installation, or no due read, wakes nothing', async () => {
  const { world, poke } = setup();
  await world.enable();
  await poke({ installation: { id: 1 }, repository: REPO });
  await poke({ installation: { id: 1 } });
  await poke({ repository: REPO });
  await poke(null);
  await poke({ installation: { id: 1 }, repository: REPO }, { ...world.env, ALERT_JOB: undefined });
  await poke({ installation: { id: 1 }, repository: REPO }, { ...world.env, INSTALLATIONS: undefined });
  assert.equal(world.jobs.commands.length, 0);
});

test('a failing object or job is logged and dropped, to be tried at the next event', async () => {
  const { world, poke } = setup();
  await world.enable(10, true);
  world.objects.failing.add('1 due-alert-scans');
  await poke({ installation: { id: 1 }, repository: REPO });
  world.objects.failing.clear();
  world.jobs.failing.add('start');
  await poke({ installation: { id: 1 }, repository: REPO });
  const original = world.jobs.get.bind(world.jobs);
  world.jobs.get = () => ({
    fetch: async () => {
      throw new Error('unreachable');
    },
  });
  await poke({ installation: { id: 1 }, repository: REPO });
  world.jobs.get = original;
  assert.deepEqual(world.reasons(), ['alert-scan-unreadable', 'alert-scan-unwoken', 'alert-scan-unwoken']);
});
