import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, mock } from 'node:test';

import { putSection } from '../../src/settings/store.ts';
import { cookie, send } from '../settings/fake.ts';
import { REPO, SETTER, World } from '../languages/helpers.ts';

let world: World;

const CONFIG = `GET /repos/${REPO}/contents/.nibfin/settings.json`;
const file = (config: unknown) => () => Response.json({ encoding: 'base64', content: Buffer.from(JSON.stringify(config)).toString('base64') });
const WITH_TEST = file({ verify: { test: { workflow: 'ci.yml' } } });
const SECTION = { setBy: SETTER, setAt: '2026-12-10T00:00:00.000Z' };
const choose = (extra: object) => putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', { ...SECTION, ...extra });

const upgrade = (language: string, target: string) => ({
  language,
  readAt: '2026-12-22T00:00:00Z',
  candidates: [],
  support: [{ line: target, end: '2028-04-30' }],
  targets: [{ line: target, since: '2026-12-01T00:00:00Z', notice: 1 }],
  ends: [],
});

beforeEach(async () => {
  world = new World('language-upgrade');
  world.languages = [upgrade('node', '24')];
  world.files.set('.nvmrc', '20');
  world.answers.set(CONFIG, WITH_TEST);
  await choose({ auto: true });
});

afterEach(() => mock.restoreAll());

const check = async () => {
  assert.equal((await world.wake()).status, 202);
  return world.run();
};
const requests = () => world.gate.repo(REPO).filter((issue) => issue.title.startsWith('Language version upgrade'));
const records = () => world.objects.keys(1).filter((key) => key.startsWith('upgrade-raised:'));

test('automatic with every condition holding files a request without pending, assigned and recorded', async () => {
  await check();
  const [request] = requests();
  assert.deepEqual(request?.labels, ['request']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.ok(request?.body?.includes('planning starts now'));
  assert.ok(!request?.body?.includes('waits for a decision'));
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  assert.equal(requests().length, 1);
  const tokens = world.calls.filter(({ call }) => call.endsWith('/access_tokens')).map(({ body }) => (JSON.parse(body) as { permissions: unknown }).permissions);
  for (const permissions of tokens) assert.deepEqual(permissions, { contents: 'read', issues: 'write' });
});

test('every step stays under 50 subrequests', async () => {
  const steps = await check();
  assert.ok(steps.every((count) => count < 50));
});

const waits = async (text: string) => {
  await check();
  assert.equal(requests().length, 1);
  const [request] = requests();
  assert.deepEqual(request?.labels, ['request', 'pending']);
  assert.ok(request?.body?.includes('### Why it waits'));
  assert.ok(request?.body?.includes(text), request?.body);
  assert.equal(records().length, 1);
};

test('without the test gate the request waits and says so', async () => {
  world.answers.set(CONFIG, file({ verify: {} }));
  await waits('has no automated-test gate now');
});

test('a saved Run filing workflow is a gate', async () => {
  world.answers.set(CONFIG, () => Response.json({}, { status: 404 }));
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'filing', { workflow: 'ci.yml' });
  await check();
  assert.deepEqual(requests()[0]?.labels, ['request']);
});

test('an older declaration in a protected path makes it wait, and names the file', async () => {
  world.files.set('.github/workflows/ci.yml', 'jobs:\n  a:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 20\n');
  await waits('declare an older version: `.github/workflows/ci.yml`');
});

test('several declared lines make it wait', async () => {
  world.files.set('.node-version', '22');
  await waits('declares several Node.js lines (`20`, `22`)');
});

test('Java waits for Oracle or an unseen vendor, and starts with a free vendor', async () => {
  world.languages = [upgrade('java', '25')];
  world.files.clear();
  world.files.set('pom.xml', '<java.version>17</java.version>');
  await waits('No declaration shows the Java vendor');
});

test('a gate that cannot be read is retried, and then the request waits', async () => {
  let reads = 0;
  world.answers.set(CONFIG, () => (reads += 1) < 3 ? Response.json({}, { status: 500 }) : WITH_TEST());
  await check();
  assert.ok(reads >= 3);
  assert.deepEqual(requests()[0]?.labels, ['request']);
});

test('notify mode reads no gate and files as before', async () => {
  await choose({});
  await check();
  assert.ok(!world.calls.some(({ call }) => call === CONFIG));
  assert.deepEqual(requests()[0]?.labels, ['request', 'pending']);
  assert.ok(!requests()[0]?.body?.includes('Why it waits'));
});

test('a choice that became notify between the decision and the filing files the notify request', async () => {
  // The decision is made with automatic chosen; the choice changes before the request is written.
  world.answers.set(CONFIG, () => {
    void choose({});
    return WITH_TEST();
  });
  await check();
  assert.deepEqual(requests()[0]?.labels, ['request', 'pending']);
  assert.ok(!requests()[0]?.body?.includes('Why it waits'));
  assert.ok(requests()[0]?.body?.includes('waits for a decision'));
});

test('an open request with the title is recorded without a comment', async () => {
  world.gate.addIssue(REPO, { title: 'Language version upgrade: Node.js 24', body: 'by a person', labels: ['request'] });
  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
});

test('a step run again after the request was created files nothing twice', async () => {
  world.jobs.failing.clear();
  await world.wake();
  // Run until the request exists, then fail the record once.
  world.objects.failing.add('* record-upgrade');
  for (let at = 0; at < 30 && !requests().length; at += 1) await world.step();
  assert.equal(requests().length, 1);
  assert.deepEqual(records(), []);
  world.objects.failing.clear();
  await world.run();
  assert.equal(requests().length, 1);
  assert.deepEqual(requests()[0]?.labels, ['request']);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
});

const auto = async (over: Record<string, string> = {}, as = {}) =>
  send(world.env, '/settings/upgrades/auto', { form: { installation: '1', repository: '10', added: 'yes', ...over }, cookie: await cookie(as) });
const section = () => (world.objects.storage(1).data.get('repo:10') as { sections: Record<string, { auto?: true; off?: true; setBy: unknown }> }).sections['language-upgrade'];

test('choosing automatic needs the tick, admin rights and the gate', async () => {
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', SECTION);
  const refused = await auto({ added: 'no' });
  assert.equal(refused.status, 400);
  assert.ok((await refused.text()).includes('before choosing automatic upgrades'));
  assert.equal(section()?.auto, undefined);

  assert.ok((await auto({ repository: '99' })).status >= 400);
  assert.equal(section()?.auto, undefined);

  world.answers.set(CONFIG, file({ verify: {} }));
  const missing = await auto();
  assert.equal(missing.status, 409);
  const text = await missing.text();
  assert.ok(text.includes('Automatic language upgrades need an automated-test gate'));
  assert.ok(text.includes('test stage') && text.includes('Run filing'));
  assert.equal(section()?.auto, undefined);
  assert.ok(world.reasons().includes('upgrade-auto-gate-missing'));

  world.answers.set(CONFIG, () => Response.json({}, { status: 500 }));
  assert.equal((await auto()).status, 502);
  assert.ok(world.reasons().includes('upgrade-auto-gate-unread'));
});

test('automatic is saved with the admin as owner, wakes the check and a second save takes over', async () => {
  await putSection(1, world.objects.store(), { id: 10, fullName: REPO }, 'language-upgrade', SECTION);
  const answer = await auto();
  assert.equal(answer.status, 303);
  assert.equal(section()?.auto, true);
  assert.deepEqual(section()?.setBy, { id: 5, login: 'alice' });
  assert.ok(world.storage.data.has('queue:10'));
  assert.ok(world.reasons().includes('upgrade-auto-saved'));
  await world.run();
  assert.deepEqual(requests()[0]?.labels, ['request']);

  assert.equal((await auto({}, { login: 'bob', userId: 6 })).status, 303);
  assert.deepEqual(section()?.setBy, { id: 6, login: 'bob' });
  assert.equal(section()?.auto, true);
  const page = await (await send(world.env, '/settings?installation=1')).text();
  const block = /Language version upgrades<\/span>.*?<\/details>/s.exec(page)?.[0] ?? '';
  assert.match(block, /data-slot="badge"[^>]*>Automatic</);
  assert.ok(block.includes('Upgrade automatically. Owner: bob.'));
  assert.ok(block.includes('Take over'));
  assert.ok(block.includes('Use Sonnet or a stronger model for the Scope stage'));
  assert.ok(block.includes('Every direct dependency, major versions included'));
  assert.match(block, /<input type="checkbox"[^>]*name="added"[^>]*value="yes"/);
  assert.match(block, /<input type="checkbox"[^>]*required/);
  assert.ok(block.includes('For Java, a vendor can be seen and none is Oracle.'));
  assert.ok(!/R13\./.test(block));
});

test('a missing App configuration and a store failure are answered', async () => {
  world.objects.failing.add('* put-section');
  assert.equal((await auto()).status, 500);
  world.objects.failing.clear();
  const env = { ...world.env, GITHUB_APP_ID: '' };
  assert.equal((await send(env, '/settings/upgrades/auto', { form: { installation: '1', repository: '10', added: 'yes' }, cookie: await cookie() })).status, 503);
});

test('notify after automatic drops the automatic choice and keeps the records; off deletes them', async () => {
  await check();
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  const form = { function: 'language-upgrade', installation: '1', repository: '10' };
  assert.equal((await send(world.env, '/settings/alerts', { form, cookie: await cookie() })).status, 303);
  assert.equal(section()?.auto, undefined);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  await world.run();
  assert.equal(requests().length, 1);
  const block = /Language version upgrades<\/span>.*?<\/details>/s.exec(await (await send(world.env, '/settings?installation=1')).text())?.[0] ?? '';
  assert.match(block, /data-slot="badge"[^>]*>On</);
  assert.ok(block.includes('Notify. Owner: alice.'));

  assert.equal((await auto()).status, 303);
  assert.deepEqual(records(), ['upgrade-raised:10:node:24']);
  await world.run();
  assert.equal(requests().length, 1);

  assert.equal((await send(world.env, '/settings/alerts/delete', { form, cookie: await cookie() })).status, 303);
  assert.deepEqual(records(), []);
  assert.equal(section()?.off, true);
});

test('Java with a free vendor starts at once, and Oracle waits', async () => {
  world.languages = [upgrade('java', '25')];
  world.files.clear();
  world.files.set('Dockerfile', 'FROM eclipse-temurin:17\n');
  await check();
  assert.deepEqual(requests()[0]?.labels, ['request']);
  assert.ok(!requests()[0]?.body?.includes('Why it waits'));
});

test('a paused automatic choice shows Paused with its Take over forms', async () => {
  const { setPause } = await import('../../src/settings/store.ts');
  await setPause(1, world.objects.store(), 'language-upgrade', 10, 5);
  const block = /Language version upgrades<\/span>.*?<\/details>/s.exec(await (await send(world.env, '/settings?installation=1')).text())?.[0] ?? '';
  assert.match(block, /data-slot="badge"[^>]*>Paused</);
  assert.ok(block.includes('Paused: alice was not an admin'));
});

test('a request without a session is refused before anything is read', async () => {
  const answer = await send(world.env, '/settings/upgrades/auto', { form: { installation: '1', repository: '10', added: 'yes' }, cookie: '' });
  assert.ok(answer.status >= 300 && answer.status < 500);
  assert.equal(section()?.auto, true);
});
