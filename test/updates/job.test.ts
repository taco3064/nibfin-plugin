import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { blobWrites, MAX_TRIES } from '../../src/filing/job.ts';
import { putSection } from '../../src/settings/store.ts';
import { UpdatesJob, type UpdatesJobStorage } from '../../src/updates/job.ts';
import { BODY } from '../../src/updates/text.ts';
import { DAY, REPO, SET_AT, SETTER, statusPayload, TITLE, World } from './helpers.ts';

let world: World;

beforeEach(async () => {
  world = new World();
  await world.enable();
});

const filedAgo = (days: number, number = 1) =>
  world.objects.storage(1).data.set('updates-filed:10', { at: new Date(Date.now() - days * DAY).toISOString(), number });

test('a gated pass files one request for the enabling admin, and records it', async () => {
  const steps = await world.pass();
  assert.ok(steps.length >= 2 && steps.every((count) => count < 50));
  const [request] = world.requests();
  assert.equal(world.requests().length, 1);
  assert.deepEqual(request?.labels, ['request']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.match(request?.body ?? '', /^<!-- nibfin-plus:updates [0-9a-f-]+ -->\n/);
  assert.ok((request?.body ?? '').includes(BODY));
  assert.doesNotMatch(request?.body ?? '', /R\d+\.\d+/);
  assert.equal(world.filed()?.number, 1);
  assert.equal(world.storage.data.size, 0);
  const token = world.calls.find(({ call }) => call.endsWith('/access_tokens'));
  assert.deepEqual(JSON.parse(token?.body ?? ''), { repository_ids: [10], permissions: { contents: 'read', issues: 'write' } });
  assert.ok(world.reasons().includes('updates-filed'));
});

test('nothing is filed again until 30 days have passed since the last request', async () => {
  filedAgo(29, 7);
  await world.pass();
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-not-due'));
  filedAgo(30, 7);
  await world.pass();
  assert.equal(world.requests().length, 1);
  assert.equal(world.filed()?.number, 1);
});

test('a second pass right after filing files nothing', async () => {
  await world.pass();
  await world.pass();
  assert.equal(world.requests().length, 1);
});

test('the gate is the verification line when it has a test stage, and only its status triggers', async () => {
  await world.enable({ workflow: '.github/workflows/ci.yml', mode: 'write' });
  await world.pass('.github/workflows/ci.yml');
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-left-to-other-trigger'));
  assert.equal(world.section().gateLost, undefined);
});

test('without a test stage the saved Run filing workflow is the gate, and its run triggers', async () => {
  world.config = null;
  await world.enable({ workflow: '.github/workflows/ci.yml', mode: 'write' });
  await world.pass();
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-left-to-other-trigger'));
  await world.pass('.github/workflows/ci.yml');
  assert.equal(world.requests().length, 1);
});

test('a lost gate is recorded once, and cleared when the gate is back', async () => {
  world.config = null;
  await world.pass();
  assert.deepEqual(world.section().gateLost?.missing, ['verify-test', 'filing']);
  assert.deepEqual(world.requests(), []);
  await world.pass();
  assert.equal(world.reasons().filter((reason) => reason === 'updates-gate-lost').length, 1);
  world.config = { verify: { test: { run: 'npm test' } } };
  await world.pass();
  assert.equal(world.section().gateLost, undefined);
  assert.equal(world.requests().length, 1);
});

test('a successful run of a repository with no Run filing workflow checks the gate', async () => {
  world.config = null;
  await world.pass('.github/workflows/other.yml');
  assert.deepEqual(world.section().gateLost?.missing, ['verify-test', 'filing']);
});

test('the enabling admin who is no longer admin pauses the function, and files nothing', async () => {
  world.permission = 'read';
  await world.pass();
  assert.deepEqual(world.requests(), []);
  assert.equal(world.objects.storage(1).data.get('paused:updates:10'), 5);
  assert.ok(world.reasons().includes('updates-setting-inactive'));
  world.permission = 'admin';
  await world.pass();
  assert.equal(world.objects.storage(1).data.has('paused:updates:10'), false);
  assert.equal(world.requests().length, 1);
});

test('an unreadable permission is retried, not taken as a loss of admin', async () => {
  world.answers.set('GET /repos/Acme/one/collaborators/alice/permission', () => new Response('x', { status: 403 }));
  await world.pass();
  assert.equal(world.objects.storage(1).data.has('paused:updates:10'), false);
  assert.deepEqual(world.requests(), []);
});

test('an open request with the title blocks filing, with no comment and no write', async () => {
  world.gate.addIssue(REPO, { title: TITLE, labels: ['request'], body: 'by a person' });
  await world.pass();
  assert.deepEqual(world.gate.writes, []);
  assert.ok(world.reasons().includes('updates-request-open'));
  assert.equal(world.filed(), undefined);
});

test('the last request is found by its stored number when the list does not show it yet', async () => {
  world.gate.addIssue(REPO, { title: TITLE, labels: ['request'] });
  world.gate.unlisted.add(`${REPO}#1`);
  filedAgo(31, 1);
  await world.pass();
  assert.deepEqual(world.gate.writes, []);
});

test('an open Issue split from the last request blocks filing; a closed one does not', async () => {
  world.gate.addIssue(REPO, { title: TITLE, labels: ['request'], state: 'closed' });
  const split = world.gate.addIssue(REPO, { title: 'Minor updates', labels: ['request'], body: `Origin: https://github.com/${REPO}/issues/1` });
  filedAgo(40, 1);
  await world.pass();
  assert.deepEqual(world.gate.writes, []);
  assert.ok(world.reasons().includes('updates-split-open'));
  split.state = 'closed';
  await world.pass();
  assert.equal(world.requests().length, 2);
});

test('a mention that is not an Origin line, a pull request and a 404 timeline do not block', async () => {
  world.gate.addIssue(REPO, { title: TITLE, labels: ['request'], state: 'closed' });
  world.gate.addIssue(REPO, { title: 'Talk', body: `see https://github.com/${REPO}/issues/1` });
  world.gate.addIssue(REPO, { title: 'Pull', body: `Origin: https://github.com/${REPO}/issues/1`, pull_request: true });
  filedAgo(40, 1);
  await world.pass();
  assert.equal(world.requests().length, 2);
  (world.requests()[1] as { state: string }).state = 'closed';
  filedAgo(40, 1);
  world.gate.deny.set(`GET /repos/${REPO}/issues/1/timeline`, 404);
  await world.pass();
  assert.equal(world.requests().length, 3);
});

test('a timeline that cannot be read is retried and then given up, filing nothing', async () => {
  world.gate.addIssue(REPO, { title: TITLE, labels: ['request'], state: 'closed' });
  filedAgo(40, 1);
  world.gate.deny.set(`GET /repos/${REPO}/issues/1/timeline`, 500);
  await world.pass();
  assert.equal(world.requests().length, 1);
  assert.ok(world.reasons().includes('updates-given-up'));
  assert.equal(world.storage.data.size, 0);
});

test('a request that was created before a failure after it is not created twice', async () => {
  world.objects.failing.add('1 record-updates');
  // The record is refused once, then the object answers again.
  world.objects.before = async (_, command) => {
    if (command === 'record-updates' && world.objects.sent.some(({ command: sent }) => sent === 'record-updates')) world.objects.failing.clear();
  };
  await world.pass();
  assert.equal(world.reasons().filter((reason) => reason === 'updates-retried').length, 1);
  assert.equal(world.requests().length, 1);
  assert.equal(world.filed()?.number, 1);
  assert.equal(world.storage.data.size, 0);
});

test('a function turned off between the steps files nothing, and records nothing', async () => {
  await world.deliver('status', statusPayload());
  await world.step();
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'updates', { off: true, setBy: SETTER, setAt: SET_AT });
  await world.run();
  assert.deepEqual(world.requests(), []);
  assert.equal(world.filed(), undefined);
});

test('a function taken over between the steps files nothing for the old owner', async () => {
  await world.deliver('status', statusPayload());
  await world.step();
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'updates', { setBy: { id: 6, login: 'bob' }, setAt: '2026-12-22T00:00:00.000Z' });
  await world.run();
  assert.deepEqual(world.requests(), []);
});

test('a wake during a step makes the job start again, and a quiet job keeps nothing', async () => {
  filedAgo(1, 1);
  let woken = false;
  world.objects.before = async (_, command) => {
    if (command !== 'updates-filed' || woken) return;
    woken = true;
    const stub = world.jobs.get(world.jobs.idFromName('updates:1:10'));
    await stub.fetch(new Request('https://updates-job/wake', {
      method: 'POST',
      body: JSON.stringify({ installationId: 1, repositoryId: 10, fullName: REPO, trigger: 'verify' }),
    }));
  };
  await world.pass();
  assert.equal(world.reasons().filter((reason) => reason === 'updates-not-due').length, 2);
  assert.equal(world.storage.data.size, 0);
  assert.equal(world.storage.alarm, null);
});

test('a step that keeps failing is given up after its tries, and the next pass starts again', async () => {
  await world.deliver('status', statusPayload());
  world.objects.failing.add('1 get-repositories');
  await world.run();
  assert.equal(world.reasons().filter((reason) => reason === 'updates-retried').length, MAX_TRIES - 1);
  assert.ok(world.reasons().includes('updates-given-up'));
  assert.equal(world.storage.data.size, 0);
  world.objects.failing.clear();
  await world.pass();
  assert.equal(world.requests().length, 1);
});

test('a filing that fails is started over a limited number of times', async () => {
  world.gate.deny.set(`POST /repos/${REPO}/issues`, 422);
  await world.pass();
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-given-up'));
  assert.equal(world.filed(), undefined);
});

test('an alarm without a job does nothing', async () => {
  await world.step();
  assert.equal(world.calls.length, 0);
});

test('a job without the App credentials or the object binding fails its step and gives up', async () => {
  await world.deliver('status', statusPayload());
  for (const env of [{ ...world.env, GITHUB_APP_PRIVATE_KEY: undefined }, { ...world.env, INSTALLATIONS: undefined }]) {
    const job = new UpdatesJob({ storage: world.storage as unknown as UpdatesJobStorage }, env);
    await assert.rejects(job.alarm());
  }
});

test('a token or settings file that cannot be had is retried, and nothing is filed', async () => {
  await world.deliver('status', statusPayload());
  world.answers.set('POST /app/installations/1/access_tokens', () => new Response('x', { status: 422 }));
  await world.run();
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-given-up'));
  world.answers.clear();
  world.answers.set(`GET /repos/${REPO}/contents/.nibfin/settings.json`, () => new Response('x', { status: 403 }));
  await world.pass();
  assert.deepEqual(world.requests(), []);
  assert.equal(world.section().gateLost, undefined);
});

test('a filing whose reads fail is started over a limited number of times', async () => {
  world.gate.deny.set(`GET /repos/${REPO}/issues`, 500);
  await world.pass();
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-given-up'));
});

test('a token that cannot be had while filing fails the step', async () => {
  await world.deliver('status', statusPayload());
  await world.step();
  world.answers.set('POST /app/installations/1/access_tokens', () => new Response('x', { status: 422 }));
  await world.run();
  assert.deepEqual(world.requests(), []);
  assert.ok(world.reasons().includes('updates-retried'));
});

test('a journal that does not fit the code starts the filing over', async () => {
  await world.deliver('status', statusPayload());
  await world.step();
  const { values } = blobWrites('journal', [{ kind: 'done', method: 'GET', path: '/elsewhere', status: 200, data: [] }], 0);
  for (const [key, value] of Object.entries(values)) world.storage.data.set(key, value);
  await world.run();
  assert.equal(world.requests().length, 1);
  assert.equal(world.storage.data.size, 0);
});

test('a request opened by a person without a body still blocks', async () => {
  world.gate.addIssue(REPO, { title: TITLE, labels: ['request'], body: undefined as unknown as string });
  await world.pass();
  assert.deepEqual(world.gate.writes, []);
});

test('a function turned off before the first step is not checked', async () => {
  await world.deliver('status', statusPayload());
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'updates', { off: true, setBy: SETTER, setAt: SET_AT });
  await world.run();
  assert.deepEqual(world.calls.filter(({ call }) => call.includes('/contents/')), []);
  assert.equal(world.storage.data.size, 0);
});
