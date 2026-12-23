import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { finishRemoval, turnOff } from '../../src/settings/store.ts';
import { dependabotPayload as dependabot, payload, REPO, SETTER, World } from './helpers.ts';

let world: World;

beforeEach(async () => {
  world = new World('dependabot');
  await world.enable();
});

/** Delivers the payloads and runs the job to its end. */
async function file(...bodies: unknown[]) {
  for (const body of bodies) await world.deliver(body);
  return world.run();
}

const tokens = () => world.calls
  .filter(({ call }) => call.endsWith('/access_tokens'))
  .map(({ body }) => (JSON.parse(body) as { permissions?: unknown }).permissions);

test('new alerts open one request for whoever turned it on, and later ones are comments', async () => {
  assert.deepEqual(await world.deliver(), [202, 'accepted']);
  await world.deliver(dependabot({ number: 2 }));
  assert.equal(world.calls.length, 0);
  await world.run();
  const [request] = world.requests();
  assert.equal(world.requests().length, 1);
  assert.deepEqual(request?.labels, ['request']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.match(request?.body ?? '', /^<!-- nibfin-plus:dependabot [0-9a-f-]+ -->\nDependabot raised/);
  assert.match(request?.body ?? '', /Alert 1:[\s\S]+Alert 2:/);
  assert.deepEqual(world.record(), { state: 'filed', version: 'none' });

  await file(dependabot({ number: 3 }));
  assert.equal(world.requests().length, 1);
  assert.match(request?.comments[0]?.body ?? '', /New Dependabot alerts[\s\S]+Alert 3:/);
  assert.ok(!world.calls.some(({ call }) => call.includes('/commits/')));
  // No pull request access, which an installation need not have accepted.
  assert.ok(tokens().length > 0);
  for (const permissions of tokens()) assert.deepEqual(permissions, { issues: 'write' });
});

test('a filed alert is not filed again, also after the request was closed', async () => {
  await file(dependabot());
  const writes = world.writes().length;
  (world.requests()[0] as { state: string }).state = 'closed';
  await file(dependabot(), dependabot({ action: 'reopened' }));
  assert.equal(world.writes().length, writes);
});

test('a dismissed alert is raised again only when it is reopened', async () => {
  await file(dependabot({ action: 'auto_dismissed' }), dependabot());
  assert.deepEqual(world.writes(), []);
  assert.deepEqual(world.record(), { state: 'dismissed' });
  await file(dependabot({ action: 'auto_reopened', alert: { auto_dismissed_at: '2026-12-01T00:00:00Z' } }));
  assert.equal(world.requests().length, 1);
});

test('an alert dismissed while it waits is not filed, and other actions do nothing', async () => {
  await file(dependabot(), dependabot({ action: 'dismissed' }));
  assert.deepEqual(world.writes(), []);
  const sent = () => world.objects.sent.filter(({ command }) => command !== 'due-alert-scans').length;
  const before = sent();
  for (const action of ['fixed', 'withdrawn', 'reintroduced', 'assignees_changed']) {
    assert.deepEqual(await world.deliver(dependabot({ action })), [200, 'ignored']);
  }
  assert.equal(sent(), before);
});

test('both functions keep their own request and records, and turning one off leaves the other', async () => {
  world.function = 'codeql';
  await world.enable();
  await file(payload());
  world.function = 'dependabot';
  await file(dependabot());
  assert.equal(world.requests().length, 1);
  const kept = () => world.objects.keys(1).filter((key) => key.startsWith('alert') && !key.startsWith('alert-scan'));
  assert.deepEqual(kept(), ['alert-request:codeql:10', 'alert-request:dependabot:10', 'alert:codeql:10:1', 'alert:dependabot:10:1']);

  await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'dependabot', SETTER);
  assert.deepEqual(kept(), ['alert-request:codeql:10', 'alert:codeql:10:1']);
  await world.enable();
  await file(dependabot({ number: 2 }));
  await finishRemoval(1, world.objects.store(), [10], []);
  assert.deepEqual(world.objects.keys(1), []);
});
