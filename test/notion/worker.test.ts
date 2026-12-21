/* Worker Proposal dispatches, from the signed webhook to the request the job files. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';

import worker from '../../src/index.ts';
import { MAX_TRIES } from '../../src/filing/job.ts';
import { SPEC_TITLE } from '../../src/proposal/index.ts';
import { deleteSection, putSection, turnOff } from '../../src/settings/store.ts';
import { APP_TOKEN } from '../settings/fake.ts';
import { World } from './fake.ts';

let world: World;
beforeEach(() => {
  world = new World();
  world.env.PROPOSAL_SENDERS = 'nibfin[bot], nibfin-staging[bot]';
});

const BODY_TEXT = 'text-only-found-in-payloads';

const payload = (over: Record<string, unknown> = {}) => ({
  project: { id: 'p-1', name: BODY_TEXT },
  version: 7,
  previous: 6,
  added: ['R1.1'],
  changed: [],
  deleted: [],
  ...over,
});

type Dispatch = { action?: unknown; login?: unknown; client?: unknown; installation?: unknown; repository?: unknown };

/** Sends a signed `repository_dispatch` and waits for its background work. */
async function dispatch(over: Dispatch = {}) {
  const body = JSON.stringify({
    action: 'action' in over ? over.action : 'nibfin-proposal-updated',
    sender: { login: 'login' in over ? over.login : 'Nibfin[bot]' },
    client_payload: 'client' in over ? over.client : payload(),
    repository: 'repository' in over ? over.repository : { id: 10, full_name: 'Acme/one' },
    installation: { id: 'installation' in over ? over.installation : 1 },
  });
  const signature = `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`;
  const headers = { 'X-GitHub-Event': 'repository_dispatch', 'X-GitHub-Delivery': 'delivery-1', 'X-Hub-Signature-256': signature };
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    new Request('https://plus.example/github', { method: 'POST', headers, body }),
    world.env,
    { waitUntil: (promise) => void pending.push(promise) },
  );
  const callsAtAnswer = world.calls.length;
  await Promise.all(pending);
  return { status: response.status, text: await response.text(), callsAtAnswer };
}

const turnOn = () => putSection(1, world.objects.store(), { id: 10, fullName: 'Acme/one' }, 'proposal', {
  setBy: { id: 5, login: 'alice' },
  setAt: '2026-11-01T00:00:00.000Z',
});

const off = () => turnOff(1, world.objects.store(), { id: 10, fullName: 'Acme/one' }, 'proposal', { id: 5, login: 'alice' });

const issues = () => world.gate.repo('Acme/one');
const jobs = () => [...world.jobs.storages.values()];

test('an accepted dispatch hands off one job without a GitHub call, and the job files for the setter', async () => {
  await turnOn();
  const answer = await dispatch();
  assert.deepEqual([answer.status, answer.callsAtAnswer, world.calls.length], [202, 0, 0]);
  assert.deepEqual([...world.jobs.storages.keys()], ['worker#1#10#p-1#7']);
  const steps = await world.run();
  assert.ok((steps[0] as number) <= 9, String(steps));
  assert.ok(steps.every((count) => count <= 36), String(steps));
  assert.deepEqual([issues()[0]?.title, issues()[0]?.assignees], [SPEC_TITLE, ['alice']]);
  assert.equal(jobs()[0]?.data.size, 0);

  await dispatch({ login: 'nibfin-staging[bot]', client: payload({ version: 8, previous: 7 }) });
  await world.run();
  await dispatch();
  await world.run();
  assert.deepEqual([issues().length, issues()[0]?.comments.length], [1, 1]);
  assert.match(world.lines(), /"reason":"spec-filed","project":"p-1","version":8/);
  for (const secret of [APP_TOKEN, BODY_TEXT, 'hook-secret']) assert.ok(!world.lines().includes(secret), secret);
});

test('other dispatch types are ignored without a call or a log line', async () => {
  await turnOn();
  world.objects.sent.length = 0;
  for (const action of ['issue-delivered', undefined]) {
    assert.deepEqual(await dispatch({ action }), { status: 200, text: 'ignored', callsAtAnswer: 0 });
  }
  assert.deepEqual([world.objects.sent.length, world.lines(), jobs().length], [0, '', 0]);
});

test('a sender that is not listed is refused and named in the log', async () => {
  await turnOn();
  for (const login of ['alice', 'nibfin', '', undefined]) {
    assert.equal((await dispatch({ login })).text, 'ignored', String(login));
  }
  assert.deepEqual(world.reasons(), Array(4).fill('proposal-sender-refused'));
  assert.match(world.lines(), /"sender":"alice"/);
  assert.match(world.lines(), /"sender":null/);
  assert.equal(jobs().length, 0);
});

test('missing configuration is logged and the event dropped', async () => {
  for (const missing of ['PROPOSAL_SENDERS', 'SPEC_SYNC_JOB', 'INSTALLATIONS'] as const) {
    const kept = world.env[missing];
    Object.assign(world.env, { [missing]: undefined });
    assert.equal((await dispatch()).text, 'dropped', missing);
    Object.assign(world.env, { [missing]: kept });
  }
  assert.deepEqual(world.reasons(), Array(3).fill('app-config-missing'));
});

test('a payload that does not fit the contract is logged and files nothing', async () => {
  await turnOn();
  const bad: Dispatch[] = [
    { installation: 0 },
    { repository: {} },
    { client: undefined },
    { client: null },
    ...[
      { project: null },
      { project: { id: 'p 1', name: 'n' } },
      { project: { id: 'x'.repeat(65), name: 'n' } },
      { project: { id: 'p', name: 'n'.repeat(101) } },
      { project: { id: 'p' } },
      { version: 0 },
      { version: '7' },
      { previous: -1 },
      { added: 'R1.1' },
      { changed: [1] },
      { deleted: undefined },
      { text: 'yes' },
      { truncated: 1 },
    ].map((over) => ({ client: payload(over) })),
  ];
  for (const over of bad) assert.equal((await dispatch(over)).text, 'dropped', JSON.stringify(over));
  assert.deepEqual(world.reasons(), Array(bad.length).fill('proposal-event-unusable'));
  assert.equal(jobs().length, 0);
});

test('a repository without the setting, or unreadable settings, or an unreachable job, files nothing', async () => {
  assert.equal((await dispatch()).status, 202);
  assert.equal((await dispatch({ repository: { id: 10 } })).status, 202);
  await turnOn();
  world.objects.failing.add('1 get-repositories');
  await dispatch();
  world.objects.failing.clear();
  world.jobs.failing.add('start');
  await dispatch();
  world.env.SPEC_SYNC_JOB = { idFromName: () => ({}), get: () => ({ fetch: () => Promise.reject(new Error('down')) }) };
  await dispatch();
  assert.deepEqual(world.reasons(), [
    'proposal-sync-off',
    'proposal-sync-off',
    'proposal-settings-unreadable',
    'proposal-job-unreachable',
    'proposal-job-unreachable',
  ]);
  assert.equal(jobs().length, 0);
});

test('a setting turned off before the job reads it files nothing', async () => {
  await turnOn();
  await dispatch();
  await off();
  await world.run();
  assert.ok(world.reasons().includes('proposal-sync-off'));
  assert.deepEqual([issues().length, jobs()[0]?.data.size], [0, 0]);
});

test('a setting of another section only is off', async () => {
  await turnOn();
  await dispatch();
  await putSection(1, world.objects.store(), { id: 10, fullName: 'Acme/one' }, 'filing', {});
  await deleteSection(1, world.objects.store(), 10, 'proposal');
  await world.run();
  assert.ok(world.reasons().includes('proposal-sync-off'));
});

test('a setter who is no longer admin files nothing', async () => {
  await turnOn();
  world.answers.set('GET /repos/Acme/one/collaborators/alice/permission', () => Response.json({ permission: 'write', user: { id: 5 } }));
  await dispatch();
  await world.run();
  assert.ok(world.reasons().includes('proposal-sync-inactive'));
  assert.equal(issues().length, 0);
});

test('a failed permission read, or a missing binding, is retried and then given up', async () => {
  await turnOn();
  world.answers.set('GET /repos/Acme/one/collaborators/alice/permission', () => Response.json({}, { status: 500 }));
  await dispatch();
  await world.run();
  assert.equal(world.reasons().filter((reason) => reason === 'spec-sync-retried').length, MAX_TRIES - 1);
  assert.ok(world.reasons().includes('spec-sync-given-up'));

  await dispatch();
  world.env.INSTALLATIONS = undefined;
  await world.run();
  assert.equal(world.reasons().filter((reason) => reason === 'spec-sync-given-up').length, 2);
  assert.equal(issues().length, 0);
});
