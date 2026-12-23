import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { MAX_TRIES } from '../../src/filing/job.ts';
import { setPause, turnOff } from '../../src/settings/store.ts';
import { REPO, SETTER, World } from '../languages/helpers.ts';

let world: World;

const upgrade = (language: string, target: string, over: Record<string, unknown> = {}) => ({
  language,
  readAt: '2026-12-22T00:00:00Z',
  candidates: [],
  support: [{ line: target, end: '2028-04-30' }],
  targets: [{ line: target, since: '2026-12-01T00:00:00Z', notice: 1 }],
  ends: [],
  ...over,
});

beforeEach(async () => {
  world = new World('language-upgrade');
  world.languages = [upgrade('node', '24', { support: [{ line: '20', end: '2026-04-30' }, { line: '24', end: '2028-04-30' }] })];
  await world.enable();
  world.files.set('.nvmrc', 'v20.1.0\n');
  world.files.set('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n');
});

const check = async () => {
  assert.equal((await world.wake()).status, 202);
  return world.run();
};
const requests = () => world.gate.repo(REPO).filter((issue) => issue.title.startsWith('Language version upgrade'));
const records = () => world.objects.keys(1).filter((key) => key.startsWith('upgrade-raised:'));

test('a repository behind its target gets one request that waits, for its owner, and it is raised once', async () => {
  await check();
  assert.equal(requests().length, 1);
  const [request] = requests();
  assert.equal(request?.title, 'Language version upgrade: Node.js 24');
  assert.deepEqual(request?.labels, ['request', 'pending']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.match(request?.body ?? '', /^<!-- nibfin-plus:upgrade [0-9a-f-]+ -->\nThis repository declares an older Node\.js line/);
  assert.ok(request?.body?.includes('`.github/workflows/ci.yml`: `22`'));
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  assert.ok(world.reasons().includes('upgrade-filed'));
  assert.deepEqual([...world.storage.data.keys()], ['installation']);
  const tokens = world.calls.filter(({ call }) => call.endsWith('/access_tokens')).map(({ body }) => (JSON.parse(body) as { permissions: unknown }).permissions);
  for (const permissions of tokens) assert.deepEqual(permissions, { contents: 'read', issues: 'write' });
  assert.ok(world.calls.every(({ call }) => !call.endsWith('/comments') || call.startsWith('GET')));

  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
  assert.ok(world.reasons().includes('upgrade-check-clear'));
});

test('every step stays under 50 subrequests', async () => {
  for (let at = 0; at < 20; at += 1) world.files.set(`d${at}/pom.xml`, '<java.version>17</java.version>');
  const steps = await check();
  assert.ok(steps.length > 3);
  assert.ok(steps.every((count) => count < 50));
});

test('an open request with the title, by anyone, is recorded and never commented on or opened again', async () => {
  const gate = world.gate;
  gate.addIssue(REPO, { title: 'Language version upgrade: Node.js 24', body: 'by a person', labels: ['request'] });
  const writes = gate.writes.length;
  await check();
  assert.equal(requests().length, 1);
  assert.equal(gate.writes.length, writes);
  assert.ok(world.reasons().includes('upgrade-request-open'));
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  assert.equal(requests()[0]?.comments.length, 0);
});

test('a request a person closed stays declined, and a line that ends later raises it once more only when none is open', async () => {
  await check();
  (requests()[0] as { state: string }).state = 'closed';
  await check();
  assert.equal(requests().length, 1);

  world.languages = [upgrade('node', '24', { support: [{ line: '20', end: '2026-04-30' }, { line: '24', end: '2028-04-30' }], ends: [{ line: '20', end: '2026-04-30', notice: 2 }] })];
  await check();
  assert.equal(requests().length, 2);
  assert.equal(requests()[1]?.state, 'open');
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  assert.equal((world.objects.storage(1).data.get('upgrade-raised:10:node:24') as { request: number }).request, requests()[1]?.number);

  // The same end raises nothing more.
  await check();
  assert.equal(requests().length, 2);
});

test('an end found while a request is open is recorded and does not raise later', async () => {
  await check();
  world.languages = [upgrade('node', '24', { ends: [{ line: '20', end: '2026-04-30', notice: 2 }] })];
  await check();
  assert.equal(requests().length, 1);
  assert.deepEqual((world.objects.storage(1).data.get('upgrade-raised:10:node:24') as { ends: string[] }).ends, ['20']);
  (requests()[0] as { state: string }).state = 'closed';
  await check();
  assert.equal(requests().length, 1);
});

test('each language with a finding gets its own request, in order, and a Java request names the vendor', async () => {
  world.languages = [upgrade('node', '24'), upgrade('java', '25', { support: [{ line: '25', end: null }] })];
  world.files.set('Dockerfile', 'FROM openjdk:17-jdk\n');
  world.files.set('pom.xml', '<java.version>1.8</java.version>');
  await check();
  assert.deepEqual(requests().map(({ title }) => title), ['Language version upgrade: Node.js 24', 'Language version upgrade: Java 25']);
  assert.ok(requests()[1]?.body?.includes('Check the license of the new Java version'));
  assert.deepEqual(records(), ['upgrade-raised:10:java:25', 'upgrade-raised:10:node:24']);
});

test('nothing is filed without a finding, without data, or with the function off, waiting for confirmation or paused', async () => {
  world.files.clear();
  await check();
  world.files.set('.nvmrc', '24.1.0');
  await check();
  world.languages = [];
  world.files.set('.nvmrc', '20');
  await check();
  assert.ok(world.reasons().includes('upgrade-no-data'));
  assert.equal(requests().length, 0);

  world.languages = [upgrade('node', '24')];
  await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', SETTER);
  await check();
  assert.equal(requests().length, 0);

  // An organization repository with no recorded owner waits for confirmation.
  world.objects.storage(1).data.clear();
  await check();
  assert.equal(requests().length, 0);
});

test('the personal account owns the function when nobody else does, and a non-admin owner pauses it', async () => {
  world.objects.storage(1).data.clear();
  await world.wake([{ id: 10, fullName: REPO, account: { id: 5, login: 'alice' } }]);
  await world.run();
  assert.deepEqual(requests()[0]?.assignees, ['alice']);

  await world.enable();
  world.permission = 'read';
  (requests()[0] as { state: string }).state = 'closed';
  world.languages = [upgrade('node', '26')];
  await check();
  assert.ok(world.reasons().includes('upgrade-setting-inactive'));
  assert.equal(world.objects.storage(1).data.has('paused:language-upgrade:10'), true);
  assert.equal(requests().length, 1);

  world.permission = 'admin';
  await setPause(1, world.objects.store(), 'language-upgrade', 10, 5);
  await check();
  assert.equal(world.objects.storage(1).data.has('paused:language-upgrade:10'), false);
  assert.equal(requests().length, 2);
});

test('a function turned off between the decision and the filing files nothing and a late turn-off leaves no record', async () => {
  world.onRelease = async () => {
    world.onRelease = async () => {};
    await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', SETTER);
  };
  await check();
  assert.equal(requests().length, 0);
  assert.deepEqual(records(), []);

  await world.enable();
  world.objects.failing.clear();
  let off = false;
  const original = world.objects.store();
  void original;
  world.gate.afterWrite = (method) => {
    if (method === 'POST' && !off) {
      off = true;
      void turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', SETTER);
    }
  };
  await check();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(records(), []);
});

test('a crash after the request is created is answered from the journal and files no second request', async () => {
  world.objects.failing.add('1 record-upgrade');
  await check();
  assert.equal(requests().length, 1);
  assert.ok(world.reasons().includes('upgrade-check-pending'));
  assert.deepEqual(records(), []);

  world.objects.failing.clear();
  await check();
  assert.equal(requests().length, 1);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  assert.equal(requests()[0]?.comments.length, 0);
});

test('a label GitHub drops fails the filing, which is retried and then kept pending', async () => {
  world.gate.dropOnCreate = { labels: true };
  await check();
  assert.ok(world.reasons().includes('upgrade-check-pending'));
  assert.equal((world.storage.data.get('queue:10') as { pending?: boolean }).pending, true);
  assert.deepEqual(records(), []);
  assert.ok(world.gate.writes.length <= MAX_TRIES * 4);
});

test('a failed read keeps the check pending and the next wake tries it again', async () => {
  world.answers.set(`GET /repos/${REPO}/issues`, () => new Response('down', { status: 500 }));
  await check();
  assert.ok(world.reasons().includes('upgrade-check-pending'));
  world.answers.clear();
  await world.wake([]);
  await world.run();
  assert.equal(requests().length, 1);
});

test('a drop deletes the queue and the running check', async () => {
  await world.wake();
  await world.step();
  const stub = world.jobs.get(world.jobs.idFromName('upgrade:1'));
  assert.equal((await stub.fetch(new Request('https://upgrade-job/drop', { method: 'POST', body: JSON.stringify({ repositories: [10], installationId: 1 }) }))).status, 200);
  assert.deepEqual([...world.storage.data.keys()], ['installation']);
  assert.equal(requests().length, 0);
});

test('a removed repository, the token of a filing and an unusable journal fail the check, and the journal is not trusted twice', async () => {
  world.answers.set('POST /app/installations/1/access_tokens', () =>
    (world.storage.data.get('job') as { step: string } | undefined)?.step === 'file'
      ? new Response('no', { status: 500 })
      : Response.json({ token: 'test-installation-token' }, { status: 201 }));
  await check();
  assert.equal(requests().length, 0);

  world.answers.clear();
  const get = world.storage.get.bind(world.storage);
  world.storage.get = (async (key: string) => {
    const value = await get(key);
    return /^journal:\d+$/.test(key) ? (value as unknown as string).replace('"path":"/repos', '"path":"/rEpos') : value;
  }) as typeof world.storage.get;
  world.objects.failing.add('1 record-upgrade');
  await check();
  assert.equal(requests().length, 1);
  assert.ok(world.reasons().includes('upgrade-check-pending'));
});

test('the release data and the records must be readable', async () => {
  world.languages = null;
  await check();
  assert.ok(world.reasons().includes('upgrade-check-pending'));
  world.languages = {} as never;
  await world.wake([]);
  await world.run();
  assert.equal(requests().length, 0);
});

test('a step that spends its calls is saved and goes on in the next one without a second request', async () => {
  for (let at = 0; at < 900; at += 1) world.gate.addIssue(REPO, { title: `other ${at}`, labels: ['request'] });
  await check();
  assert.equal(requests().length, 1);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
});

test('a job without the release binding fails the check', async () => {
  delete (world.env as { LANGUAGE_RELEASES?: unknown }).LANGUAGE_RELEASES;
  await check();
  assert.ok(world.reasons().includes('upgrade-check-pending'));
});
