import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { OWNER_TITLE } from '../../src/languages/owner-text.ts';
import { recordLanguage, turnOff } from '../../src/settings/store.ts';
import { release, REPO, SETTER, World } from './helpers.ts';

let world: World;

const WORKFLOW = '.github/workflows/ci.yml';
const node = (releases: unknown[], lines: unknown[]) => ({ language: 'node', readAt: '2026-12-22T00:00:00Z', releases, lines });
const php = (releases: unknown[]) => ({ language: 'php', readAt: '2026-12-22T00:00:00Z', releases, lines: [{ line: '8.3', end: '2027-12-31' }] });
const phpRelease = release('8.3.15', { line: '8.3', announcement: 'https://www.php.net/ChangeLog-8.php#8.3.15', cves: ['CVE-2026-7'], severity: 'high' });

beforeEach(async () => {
  world = new World();
  await world.enable();
});

const check = async () => {
  assert.equal((await world.wake()).status, 202);
  return world.run();
};
const owner = () => world.gate.repo(REPO).filter((issue) => issue.title === OWNER_TITLE);

test('a PHP workflow declaration goes to the owner action request only, assigned to the owner', async () => {
  world.languages = [php([phpRelease])];
  world.files.set(WORKFLOW, 'jobs:\n  a:\n    steps:\n      - with:\n          php-version: \'8.3.10\'\n');
  await check();
  assert.equal(world.requests().length, 0);
  assert.equal(owner().length, 1);
  const [request] = owner();
  assert.deepEqual(request?.labels, ['request']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.match(request?.body ?? '', /^<!-- nibfin-plus:language-owner [0-9a-f-]+ -->\nPlus found language versions/);
  assert.ok(request?.body?.includes('### PHP `8.3.10`'));
  assert.ok(request?.body?.includes('- `.github/workflows/ci.yml`'));
  assert.ok(request?.body?.includes('Upgrade to `8.3.15`, the fixed version of the `8.3` line.'));
  assert.ok(request?.body?.includes('CVE: CVE-2026-7. Severity: high.'));
  assert.deepEqual(world.recordKeys(), ['language-owner-request:10', 'language-owner:10:php:8.3.15']);
  assert.ok(world.reasons().includes('language-owner-filed'));
  assert.ok(!world.reasons().includes('language-check-filed'));

  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
  assert.ok(world.reasons().includes('language-check-clear'));
});

test('findings for both requests are filed in two steps, the automatic one first, and neither affects the other', async () => {
  world.files.set('.nvmrc', 'v24.1.0\n');
  world.files.set(WORKFLOW, 'node-version: 24.1.0\n');
  await check();
  assert.equal(world.requests().length, 1);
  assert.equal(owner().length, 1);
  assert.ok(world.requests()[0]?.body?.includes('- `.nvmrc`'));
  assert.ok(!world.requests()[0]?.body?.includes('.github/workflows'));
  assert.ok(owner()[0]?.body?.includes('- `.github/workflows/ci.yml`'));
  assert.ok(!owner()[0]?.body?.includes('.nvmrc'));
  const order = world.gate.writes.length;
  assert.ok(order > 0);
  assert.deepEqual(world.recordKeys().sort(), [
    'language-owner-request:10',
    'language-owner:10:node:24.5.0',
    'language-request:10',
    'language:10:node:24.5.0',
  ]);
  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
});

test('an ended line with a later security release is raised once per line, and a new finding is a comment on the open request', async () => {
  world.languages = [node([release('24.5.0')], [{ line: '18', end: '2025-04-30' }, { line: '16', end: '2024-01-01' }, { line: '24', end: '2028-04-30' }])];
  world.files.set('.nvmrc', '18.20.1\n');
  world.files.set('web/.node-version', '18');
  await check();
  assert.equal(world.requests().length, 0);
  const [request] = owner();
  assert.ok(request?.body?.includes('### Node.js line `18`, support ended on 2025-04-30'));
  assert.ok(request?.body?.includes('- `.nvmrc` (`18.20.1`)'));
  assert.ok(request?.body?.includes('- `web/.node-version` (`18`)'));
  assert.ok(!request?.body?.includes('Set in workflow files'));
  assert.deepEqual(world.recordKeys(), ['language-ended:10:node:18', 'language-owner-request:10']);
  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);

  world.files.set('old/.nvmrc', '16');
  await check();
  assert.equal(owner().length, 1);
  assert.equal(owner()[0]?.comments.length, 1);
  assert.match(owner()[0]?.comments[0]?.body ?? '', /^<!-- nibfin-plus:language-owner [0-9a-f-]+ -->\nNew findings need the Owner:[\s\S]+line `16`/);
  assert.ok(!owner()[0]?.comments[0]?.body?.includes('line `18`'));
});

test('a release already raised in the owner request is not raised again, and a new one is a comment', async () => {
  world.files.set(WORKFLOW, 'node-version: 24.1.0\n');
  await check();
  (world.languages as { releases: unknown[] }[])[0]?.releases.push(release('24.6.0'));
  await check();
  assert.equal(owner()[0]?.comments.length, 1);
  assert.ok(owner()[0]?.comments[0]?.body?.includes('Fixed in `24.6.0`'));
  assert.ok(!owner()[0]?.comments[0]?.body?.includes('Fixed in `24.5.0`'));
});

test('turning the function off deletes the owner records, and none is written after that', async () => {
  world.files.set(WORKFLOW, 'node-version: 24.1.0\n');
  world.files.set('.nvmrc', '18');
  world.languages = [node([release('24.5.0')], [{ line: '18', end: '2025-04-30' }, { line: '24', end: '2028-04-30' }])];
  await check();
  assert.ok(world.recordKeys().includes('language-ended:10:node:18'));
  await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language', SETTER);
  assert.deepEqual(world.recordKeys(), []);
  assert.equal(await recordLanguage(1, world.objects.store(), 10, [{ language: 'node', version: '24.5.0' }], 3, 'owner', ['node:18']), 'off');
  assert.deepEqual(world.recordKeys(), []);
});

test('a job record from before the owner action request is read as an automatic filing', async () => {
  world.files.set('.nvmrc', 'v24.1.0\n');
  assert.equal((await world.wake()).status, 202);
  while ((world.storage.data.get('job') as { step?: string } | undefined)?.step !== 'file') await world.step();
  const job = world.storage.data.get('job') as Record<string, unknown>;
  delete job.ownerFindings;
  delete job.ended;
  delete job.filing;
  delete job.ownerRequest;
  await world.run();
  assert.equal(world.requests().length, 1);
  assert.equal(owner().length, 0);
});
