/*
 * The functions that are on without a settings step: from the webhooks to the request, and the
 * settings page's forms that turn them off, confirm them and take them over.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';

import worker from '../../src/index.ts';
import type { AlertJobInput } from '../../src/alerts/job.ts';
import { dependabotPayload, payload, REPO, SETTER, World } from '../alerts/helpers.ts';
import { World as SyncWorld } from '../notion/fake.ts';
import { cookie, send } from './fake.ts';

const PERSON = { id: 5, login: 'alice', type: 'User' };
const OTHER = { id: 6, login: 'bob', type: 'User' };
const permission = `GET /repos/${REPO}/collaborators/alice/permission`;

let world: World;
beforeEach(() => {
  world = new World('dependabot');
});

/** A delivery for a repository of the account `owner`. */
function alert(number = 1, owner: unknown = PERSON) {
  const body = dependabotPayload({ number });
  return { ...body, repository: { ...body.repository, owner } };
}

async function file(...bodies: unknown[]) {
  for (const body of bodies) await world.deliver(body);
  return world.run();
}

async function event(name: string, body: unknown) {
  const text = JSON.stringify(body);
  const headers = {
    'X-GitHub-Event': name,
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(text).digest('hex')}`,
  };
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body: text });
  return (await worker.fetch(request, world.env, { waitUntil: () => {} })).text();
}

const install = (sender: unknown = PERSON) => event('installation', { action: 'created', installation: { id: 1 }, sender });
const add = (sender: unknown) => event('installation_repositories', {
  action: 'added',
  installation: { id: 1 },
  repositories_added: [{ id: 10 }],
  sender,
});

const change = async (action: 'save' | 'delete', over: { id: number; login: string } = SETTER) => {
  const path = action === 'save' ? '/settings/alerts' : '/settings/alerts/delete';
  const form = { function: 'dependabot', installation: '1', repository: '10' };
  return send(world.env, path, { form, cookie: await cookie({ userId: over.id, login: over.login }) });
};

const block = async (account: unknown = undefined) => {
  if (account) {
    world.github.answers.set('GET /user/installations', () => Response.json({ installations: [{ id: 1, account }] }));
  }
  const text = await (await send(world.env, '/settings?installation=1')).text();
  return /Dependency vulnerabilities<\/span><span data-slot="badge"[^>]*>.*?<\/details>/.exec(text.split('id="repository-')[1] ?? '')?.[0] ?? '';
};
const badge = async (account?: unknown) => /data-slot="badge"[^>]*>([^<]*)</.exec(await block(account))?.[1];

test('on a personal account without a record, alerts are filed for the account owner', async () => {
  await file(alert());
  assert.deepEqual(world.requests()[0]?.assignees, ['alice']);
  const shown = await block(PERSON);
  assert.ok(shown.includes('On by default. Owner: alice.'));
  assert.ok(shown.includes('>Take over</button>') && shown.includes('>Turn off</button>'));
});

test('in an organization without a record nothing is filed or stored until an admin confirms', async () => {
  world.objects.storage(1).data.clear();
  await file(alert(1, { id: 7, login: 'Acme', type: 'Organization' }));
  assert.deepEqual([world.writes(), world.objects.keys(1), world.calls.length], [[], [], 0]);
  const waiting = await block({ login: 'Acme', type: 'Organization' });
  assert.ok(waiting.includes('this function waits'));
  assert.equal((await change('save')).status, 303);
  world.settleReads();
  await file(alert(1, null));
  assert.deepEqual(world.requests()[0]?.assignees, ['alice']);
});

test('a recorded installer is assigned, and a bot that installed it is not recorded', async () => {
  assert.equal(await install({ id: 9, login: 'app[bot]', type: 'Bot' }), 'ignored');
  assert.equal(await install(), 'recorded');
  await file(alert(1, null));
  assert.deepEqual(world.requests()[0]?.assignees, ['alice']);
});

test('off survives later events and a redelivered addition, until an admin turns it on', async () => {
  await install();
  await file(alert());
  assert.equal((await change('delete')).status, 303);
  await add(OTHER);
  await install(OTHER);
  await file(alert(2));
  assert.equal(world.record(2), undefined);
  assert.equal(await badge(), 'Off');
  await change('save', OTHER);
  assert.equal(await badge(), 'On');
  assert.ok((await block()).includes('Set by bob on'));
});

for (const [name, answer] of [
  ['is no longer admin', () => Response.json({ permission: 'write', user: { id: 5 } })],
  ['was renamed or deleted', () => Response.json({}, { status: 404 })],
] as const) {
  test(`an owner who ${name} pauses the function until another admin takes over`, async () => {
    await install();
    world.answers.set(permission, answer);
    await file(alert());
    assert.ok(world.reasons().includes('alerts-setting-inactive'));
    assert.deepEqual([world.writes(), world.record()], [[], undefined]);
    const paused = await block();
    assert.match(paused, />Paused<\/span>/);
    assert.ok(paused.includes('Paused: alice was not an admin of this repository at the last event.'));
    await change('save', { id: 6, login: 'bob' });
    assert.equal(await badge(), 'On');
    assert.ok(!world.objects.keys(1).some((key) => key.startsWith('paused:')));
  });
}

test('a pause ends by itself when the owner is admin at the next event', async () => {
  await install();
  world.answers.set(permission, () => Response.json({ permission: 'write', user: { id: 5 } }));
  await file(alert());
  assert.equal(await badge(), 'Paused');
  world.answers.delete(permission);
  await file(alert());
  assert.equal(await badge(), 'On');
  assert.equal(world.requests().length, 1);
});

test('a job stored without the name and account uses the stored entry', async () => {
  await world.enable();
  await world.deliver(alert());
  const job = world.storage.data.get('job') as { input: AlertJobInput };
  const { fullName, account, ...input } = job.input;
  assert.deepEqual([fullName, account], [REPO, { id: 5, login: 'alice' }]);
  world.storage.data.set('job', { ...job, input });
  await world.run();
  assert.equal(world.requests().length, 1);
});

test('a batch settled after its records were removed writes nothing', async () => {
  await install();
  await world.deliver(alert());
  world.objects.before = async (_, command) => {
    if (command === 'settle-alerts') world.objects.storage(1).data.clear();
  };
  await world.run();
  // The cleared record also made the read of the open alerts due, which the fake repository allows.
  assert.deepEqual(world.objects.keys(1).filter((key) => !key.startsWith('alert-scan:')), []);
});

test('a CodeQL request without a mapped Issue goes to the owner', async () => {
  world.function = 'codeql';
  world.settleReads();
  await install();
  await file(payload());
  assert.deepEqual(world.requests()[0]?.assignees, ['alice']);
});

async function proposal(sync: SyncWorld, version: number, owner: unknown = PERSON) {
  const body = JSON.stringify({
    action: 'nibfin-proposal-updated',
    sender: { login: 'nibfin[bot]' },
    client_payload: { project: { id: 'p', name: 'n' }, version, previous: version - 1, added: [], changed: [], deleted: [] },
    repository: { id: 10, full_name: 'Acme/one', owner },
    installation: { id: 1 },
  });
  const headers = {
    'X-GitHub-Event': 'repository_dispatch',
    'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}`,
  };
  const pending: Promise<unknown>[] = [];
  const request = new Request('https://plus.example/github', { method: 'POST', headers, body });
  await worker.fetch(request, sync.env, { waitUntil: (promise) => void pending.push(promise) });
  await Promise.all(pending);
}

test('Worker Proposal sync files for the account owner, pauses, and ends the pause', async () => {
  const sync = new SyncWorld();
  sync.env.PROPOSAL_SENDERS = 'nibfin[bot]';
  await proposal(sync, 2);
  await sync.run();
  assert.deepEqual(sync.gate.repo('Acme/one')[0]?.assignees, ['alice']);

  sync.answers.set(permission.replace(REPO, 'Acme/one'), () => Response.json({}, { status: 404 }));
  await proposal(sync, 3);
  await sync.run();
  assert.ok(sync.reasons().includes('proposal-sync-inactive'));
  assert.ok(sync.objects.storage(1).data.has('paused:proposal:10'));

  sync.answers.clear();
  await proposal(sync, 4);
  await sync.run();
  assert.ok(!sync.objects.storage(1).data.has('paused:proposal:10'));
  assert.equal(sync.gate.repo('Acme/one')[0]?.comments.length, 1);
});

test('a Proposal job stored without the name takes it from the entry, and needs one', async () => {
  const sync = new SyncWorld();
  sync.env.PROPOSAL_SENDERS = 'nibfin[bot]';
  await proposal(sync, 2);
  const [storage] = [...sync.jobs.storages.values()];
  const job = storage?.data.get('job') as { input: { fullName?: string } };
  delete job.input.fullName;
  storage?.data.set('job', job);
  await sync.run();
  assert.ok(sync.reasons().includes('proposal-sync-off'));
  assert.equal(sync.gate.repo('Acme/one').length, 0);
});
