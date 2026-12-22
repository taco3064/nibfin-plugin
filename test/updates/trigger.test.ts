import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { runPayload, statusPayload, World } from './helpers.ts';

let world: World;

beforeEach(async () => {
  world = new World();
  await world.enable({ workflow: '.github/workflows/ci.yml', mode: 'write' });
});

const woken = () => world.jobs.commands.length;

test('a verification success on the default branch wakes the job, and the answer is the same as before', async () => {
  assert.deepEqual(await world.deliver('status', statusPayload()), [202, 'accepted']);
  assert.equal(woken(), 1);
  assert.deepEqual([...world.storage.data.get('triggers') as string[]], ['verify']);
});

test('only a successful verification of a commit on the default branch counts', async () => {
  for (const over of [{ state: 'failure' }, { context: 'other' }, { branches: [{ name: 'dev' }] }, { sha: 'abc' }]) {
    assert.deepEqual(await world.deliver('status', statusPayload(over)), [200, 'ignored']);
  }
  assert.equal(woken(), 0);
});

test('a successful run of the saved workflow on the default branch wakes the job', async () => {
  assert.equal((await world.deliver('workflow_run', runPayload()))[0], 200);
  assert.equal(woken(), 1);
  assert.deepEqual([...world.storage.data.get('triggers') as string[]], ['run:.github/workflows/ci.yml']);
});

test('a run that is not a success of the repository itself on its default branch is ignored', async () => {
  const cases = [
    { conclusion: 'failure' },
    { conclusion: undefined },
    { head_branch: 'dev' },
    { head_branch: undefined },
    { head_repository: { id: 99 } },
    { head_repository: null },
    { path: '.github/workflows/other.yml' },
    { path: 'ci.yml' },
    { path: `.github/workflows/${'a'.repeat(300)}` },
    { path: 5 },
  ];
  for (const over of cases) await world.deliver('workflow_run', runPayload(over));
  assert.equal(woken(), 0);
  await world.deliver('workflow_run', { ...runPayload(), action: 'requested' });
  assert.equal(woken(), 0);
});

test('a function that is off is not woken', async () => {
  const other = new World();
  await other.deliver('status', statusPayload());
  await other.deliver('workflow_run', runPayload());
  assert.equal(other.jobs.commands.length, 0);
});

test('a repository without a saved workflow is woken by any successful default-branch run', async () => {
  const other = new World();
  await other.enable();
  await other.deliver('workflow_run', runPayload({ path: '.github/workflows/any.yml' }));
  assert.equal(other.jobs.commands.length, 1);
});

test('unreadable settings or an unreachable job are logged, and the answers stay', async () => {
  world.objects.failing.add('1 get-repositories');
  assert.equal((await world.deliver('status', statusPayload()))[0], 202);
  assert.ok(world.reasons().includes('updates-settings-unreadable'));
  world.objects.failing.clear();
  world.jobs.failing.add('start');
  assert.equal((await world.deliver('status', statusPayload()))[0], 202);
  assert.ok(world.reasons().includes('updates-trigger-unreachable'));
});

test('a job that cannot be asked at all is logged too', async () => {
  const down = async (): Promise<Response> => {
    throw new Error('down');
  };
  const jobs = { idFromName: () => ({}), get: () => ({ fetch: down }) };
  world.env.UPDATES_JOB = jobs;
  await world.deliver('status', statusPayload());
  assert.ok(world.reasons().includes('updates-trigger-unreachable'));
});

test('without the binding nothing is woken', async () => {
  const bare = new World(false);
  await bare.enable();
  assert.deepEqual(await bare.deliver('status', statusPayload()), [202, 'accepted']);
  assert.equal(bare.jobs.commands.length, 0);
});

test('the job refuses a wake it cannot use', async () => {
  const stub = world.jobs.get(world.jobs.idFromName('updates:1:10'));
  for (const body of [{}, { installationId: 1, repositoryId: 10, fullName: 'bad name', trigger: 'verify' }, { installationId: 1, repositoryId: 10, fullName: 'a/b', trigger: 'x' }]) {
    const answer = await stub.fetch(new Request('https://updates-job/wake', { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(answer.status, 400);
  }
  assert.equal(world.storage.data.size, 0);
});

test('a job remembers at most ten distinct triggers', async () => {
  const stub = world.jobs.get(world.jobs.idFromName('updates:1:10'));
  for (let at = 0; at < 12; at += 1) {
    await stub.fetch(new Request('https://updates-job/wake', {
      method: 'POST',
      body: JSON.stringify({ installationId: 1, repositoryId: 10, fullName: 'Acme/one', trigger: `run:.github/workflows/w${at}.yml` }),
    }));
  }
  assert.equal((world.storage.data.get('triggers') as string[]).length, 10);
});
