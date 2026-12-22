import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { MAX_TRIES } from '../../src/filing/job.ts';
import { setPause, turnOff } from '../../src/settings/store.ts';
import { release, REPO, SETTER, World } from './helpers.ts';

let world: World;

beforeEach(async () => {
  world = new World();
  await world.enable();
  world.files.set('.nvmrc', 'v24.1.0\n');
  world.files.set('web/.node-version', '24.5.0');
  world.files.set('api/.nvmrc', 'lts/*');
});

const check = async () => {
  assert.equal((await world.wake()).status, 202);
  return world.run();
};

test('a repository declaring an affected version gets one request for its owner, with the listed fields', async () => {
  await check();
  const [request] = world.requests();
  assert.equal(world.requests().length, 1);
  assert.deepEqual(request?.labels, ['request']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.match(request?.body ?? '', /^<!-- nibfin-plus:language [0-9a-f-]+ -->\nOfficial security releases/);
  assert.ok(request?.body?.includes('### Node.js `24.1.0`'));
  assert.ok(request?.body?.includes('- `.nvmrc`'));
  assert.ok(!request?.body?.includes('web/.node-version'));
  assert.ok(request?.body?.includes('Upgrade to `24.5.0`, the fixed version of the `24` line.'));
  assert.ok(request?.body?.includes('CVE: CVE-2026-1. Severity: high.'));
  assert.ok(request?.body?.includes('the Owner has to update it there.'));
  assert.ok(world.reasons().includes('language-check-filed'));
  assert.deepEqual(world.recordKeys(), ['language-request:10', 'language:10:node:24.5.0']);
  assert.deepEqual([...world.storage.data.keys()], ['installation']);
  const tokens = world.calls.filter(({ call }) => call.endsWith('/access_tokens')).map(({ body }) => (JSON.parse(body) as { permissions: unknown }).permissions);
  assert.ok(tokens.length > 0);
  for (const permissions of tokens) assert.deepEqual(permissions, { contents: 'read', issues: 'write' });
});

test('the same release is not raised twice, a new one is a comment on the open request', async () => {
  await check();
  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
  assert.ok(world.reasons().includes('language-check-clear'));

  (world.languages as { releases: unknown[] }[])[0]?.releases.push(release('24.6.0'));
  await check();
  assert.equal(world.requests().length, 1);
  assert.equal(world.requests()[0]?.comments.length, 1);
  assert.match(world.requests()[0]?.comments[0]?.body ?? '', /New security releases affect this repository:[\s\S]+`24\.6\.0`/);
  assert.ok(!world.requests()[0]?.comments[0]?.body?.includes('Fixed in `24.5.0`'));
});

test('a closed request is not reused, and the request last written is used while GitHub\'s list lags', async () => {
  await check();
  (world.requests()[0] as { state: string }).state = 'closed';
  (world.languages as { releases: unknown[] }[])[0]?.releases.push(release('24.6.0'));
  await check();
  assert.equal(world.requests().length, 2);
  world.gate.unlisted.add(`${REPO}#${world.requests()[1]?.number}`);
  (world.languages as { releases: unknown[] }[])[0]?.releases.push(release('24.7.0'));
  await check();
  assert.equal(world.requests().length, 2);
  assert.equal(world.requests()[1]?.comments.length, 1);
});

test('nothing is filed without a finding, without release data or with a function that is not on', async () => {
  world.files.clear();
  await check();
  world.files.set('.nvmrc', '24.5.0');
  await check();
  world.languages = [];
  world.files.set('.nvmrc', '24.1.0');
  await check();
  assert.ok(world.reasons().includes('language-no-data'));
  world.languages = null;
  await check();
  assert.deepEqual(world.gate.writes, []);

  await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language', SETTER);
  const sent = world.calls.length;
  await check();
  assert.equal(world.calls.length, sent);
});

test('an owner who is no longer admin pauses the function and nothing is filed; an admin again ends the pause', async () => {
  world.permission = 'write';
  await check();
  assert.deepEqual(world.gate.writes, []);
  assert.equal(world.objects.storage(1).data.get('paused:language:10'), 5);
  assert.ok(world.reasons().includes('language-setting-inactive'));
  assert.deepEqual([...world.storage.data.keys()], ['installation']);

  world.permission = 'admin';
  await check();
  assert.equal(world.objects.storage(1).data.has('paused:language:10'), false);
  assert.equal(world.requests().length, 1);
});

test('a take-over by another admin ends the pause and checks again', async () => {
  await setPause(1, world.objects.store(), 'language', 10, 5);
  await check();
  assert.equal(world.objects.storage(1).data.has('paused:language:10'), false);
  assert.equal(world.requests().length, 1);
});

test('a check that keeps failing stays pending, the others go on, and the next wake tries it again', async () => {
  world.answers.set(`GET /repos/${REPO}`, () => new Response('down', { status: 500 }));
  await world.wake([{ id: 10, fullName: REPO }, { id: 11, fullName: 'Acme/two' }]);
  await world.run();
  assert.ok(world.reasons().includes('language-check-pending'));
  assert.equal(world.storage.data.has('queue:10'), true);
  assert.equal((world.storage.data.get('queue:10') as { pending?: boolean }).pending, true);
  assert.equal(world.storage.data.has('queue:11'), false);
  assert.equal(world.storage.data.has('job'), false);
  assert.equal(world.calls.filter(({ call }) => call === `GET /repos/${REPO}`).length, 4 * MAX_TRIES);
  assert.equal(world.storage.alarm, null);

  world.answers.clear();
  await world.wake([]);
  await world.run();
  assert.equal(world.requests().length, 1);
  assert.deepEqual([...world.storage.data.keys()], ['installation']);
});

test('a wake during a check starts it again, and a drop deletes the queue and the running check', async () => {
  await world.wake();
  await world.step();
  await world.wake();
  await world.run();
  assert.equal(world.reasons().filter((reason) => reason === 'language-check-filed').length, 1);
  assert.ok(world.reasons().includes('language-check-clear'));

  await world.wake();
  await world.step();
  const stub = world.jobs.get(world.jobs.idFromName('language:1'));
  await stub.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: [11] }) }));
  assert.ok(world.storage.data.has('job'));
  await stub.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: [10] }) }));
  assert.deepEqual([...world.storage.data.keys()], ['installation']);
  await world.run();
  await stub.fetch(new Request('https://language-job/drop', { method: 'POST', body: JSON.stringify({ repositories: 'all' }) }));
  assert.equal(world.storage.data.size, 0);
});

test('a bad wake is refused, and bad repositories are skipped', async () => {
  const stub = world.jobs.get(world.jobs.idFromName('language:1'));
  const post = (body: unknown) => stub.fetch(new Request('https://language-job/wake', { method: 'POST', body: JSON.stringify(body) }));
  assert.equal((await post({ installationId: 'x', repositories: [] })).status, 400);
  assert.equal((await post({ installationId: 1, repositories: [{ id: 0, fullName: REPO }, { id: 3, fullName: 'bad name' }, { id: 4 }] })).status, 202);
  assert.deepEqual([...world.storage.data.keys()], ['installation']);
});

test('turning the function off deletes its records, and a record written after that is refused', async () => {
  await check();
  assert.ok(world.recordKeys().length > 0);
  await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language', SETTER);
  assert.deepEqual(world.recordKeys(), []);
  const { recordLanguage } = await import('../../src/settings/store.ts');
  assert.equal(await recordLanguage(1, world.objects.store(), 10, [{ language: 'node', version: '24.5.0' }], 3), 'off');
  assert.deepEqual(world.recordKeys(), []);
});

test('a step that fails is retried, a filing that failed starts over, and the subrequests of each step stay under 50', async () => {
  const steps = await check();
  assert.ok(steps.length >= 4);
  for (const count of steps) assert.ok(count <= 50, `${count} subrequests`);

  world.files.clear();
  for (let at = 0; at < 14; at += 1) world.files.set(`d${at}/.nvmrc`, '24.0.0');
  (world.languages as { releases: unknown[] }[])[0]?.releases.push(release('24.9.0'));
  const more = await check();
  for (const count of more) assert.ok(count <= 50, `${count} subrequests`);
  assert.equal(world.calls.filter(({ call }) => call.includes('/git/blobs/')).length, 3 + 14);
});

test('a filing that fails is tried again from the start, then kept pending', async () => {
  world.answers.set(`POST /repos/${REPO}/issues`, () => Response.json({}, { status: 422 }));
  await check();
  assert.ok(world.reasons().includes('language-check-pending'));
  assert.equal(world.requests().length, 0);
  assert.deepEqual(world.recordKeys(), []);
});

test('a truncated tree and more files than the cap are logged', async () => {
  world.truncated = true;
  for (let at = 0; at < 40; at += 1) world.files.set(`d${String(at).padStart(2, '0')}/.nvmrc`, '24.0.0');
  await check();
  assert.ok(world.reasons().includes('language-tree-truncated'));
  assert.ok(world.reasons().includes('language-files-capped'));
});

test('an unusable default branch, tree or blob is a failure of the step', async () => {
  world.branch = '';
  await check();
  assert.ok(world.reasons().includes('language-check-pending'));
  world.branch = 'main';
  world.answers.set(`GET /repos/${REPO}/git/trees/main`, () => Response.json({ tree: 'x' }));
  await world.wake();
  await world.run();
  assert.equal(world.requests().length, 0);
  world.answers.clear();
  world.answers.set(`GET /repos/${REPO}/git/blobs/${'1'.padStart(40, '0')}`, () => Response.json({ content: 'x', encoding: 'utf-8' }));
  await world.wake();
  await world.run();
  // The file that was skipped declared the affected version.
  assert.equal(world.requests().length, 0);
});

const keepsPending = async () => {
  await world.wake();
  await world.run();
  assert.ok(world.reasons().includes('language-check-pending'));
  assert.equal((world.storage.data.get('queue:10') as { pending?: boolean }).pending, true);
};

test('a job without its credentials, binding or release data keeps the check pending', async () => {
  const { GITHUB_APP_ID: id, INSTALLATIONS: installations, LANGUAGE_RELEASES: releases } = world.env;
  delete world.env.GITHUB_APP_ID;
  await keepsPending();
  world.env.GITHUB_APP_ID = id;
  delete world.env.INSTALLATIONS;
  await keepsPending();
  world.env.INSTALLATIONS = installations;
  delete world.env.LANGUAGE_RELEASES;
  await keepsPending();
  world.env.LANGUAGE_RELEASES = releases;
  world.languages = 'x' as unknown as unknown[];
  await keepsPending();
  assert.deepEqual(world.gate.writes, []);
});

test('a token that cannot be minted fails the step', async () => {
  world.answers.set('POST /app/installations/1/access_tokens', () => new Response('no', { status: 500 }));
  await keepsPending();
});

test('a function turned off between the decision and the filing files nothing', async () => {
  world.onRelease = async () => {
    await turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'language', SETTER);
  };
  await world.wake();
  await world.run();
  assert.deepEqual(world.gate.writes, []);
  assert.equal(world.storage.data.has('queue:10'), false);
});

test('a wake that arrives while a check fails asks for a new check instead of keeping it pending', async () => {
  let bumped = false;
  world.answers.set(`GET /repos/${REPO}`, () => {
    if (!bumped) {
      bumped = true;
      const entry = world.storage.data.get('queue:10') as { wakes: number };
      world.storage.data.set('queue:10', { ...entry, wakes: entry.wakes + 1 });
    }
    return new Response('down', { status: 500 });
  });
  await world.wake();
  await world.run();
  assert.equal((world.storage.data.get('queue:10') as { pending?: boolean }).pending, true);
  assert.equal((world.storage.data.get('queue:10') as { wakes: number }).wakes, 2);
});

test('a filing that cannot read what it needs, a token lost while filing and a journal that no longer fits fail the check', async () => {
  world.answers.set(`GET /repos/${REPO}/issues`, () => new Response('down', { status: 500 }));
  await keepsPending();
  assert.deepEqual(world.gate.writes, []);

  world.answers.clear();
  world.answers.set('POST /app/installations/1/access_tokens', () =>
    (world.storage.data.get('job') as { step: string } | undefined)?.step === 'file'
      ? new Response('no', { status: 500 })
      : Response.json({ token: 'test-installation-token' }, { status: 201 }));
  await world.wake();
  await world.run();
  assert.deepEqual(world.gate.writes, []);

  world.answers.clear();
  const get = world.storage.get.bind(world.storage);
  world.storage.get = (async (key: string) => {
    const value = await get(key);
    return /^journal:\d+$/.test(key) ? (value as unknown as string).replace('"path":"/repos', '"path":"/rEpos') : value;
  }) as typeof world.storage.get;
  world.objects.failing.add('1 record-language');
  await world.wake();
  await world.run();
  // The request written before the journal stopped fitting is not written again.
  assert.equal(world.gate.writes.length, 1);
  assert.ok(world.reasons().includes('language-check-pending'));
});
