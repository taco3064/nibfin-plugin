import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Env } from '../../src/index.ts';
import { readNibfinConfig } from '../../src/github/app.ts';
import { repositorySettings } from '../../src/settings/index.ts';
import { finishRemoval, putSection } from '../../src/settings/store.ts';
import { gateOf, updatesState } from '../../src/settings/updates.ts';
import { LANGUAGE_GOAL, UPGRADE_RULES } from '../../src/ui/upgrade-rules.ts';
import { cookie, environment, FakeGitHub, MemoryObjects, send } from './fake.ts';

let objects: MemoryObjects;
let env: Env;
let github: FakeGitHub;

const CONFIG = 'GET /repos/Acme/one/contents/.nibfin/settings.json';
const file = (config: unknown) => () => Response.json({ encoding: 'base64', content: Buffer.from(JSON.stringify(config)).toString('base64') });
const WITH_TEST = file({ verify: { test: { workflow: 'ci.yml' } } });

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two'], [12, 'readonly', false]);
  github.answers.set(CONFIG, WITH_TEST);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) => ({ installation: '1', repository: '10', added: 'yes', ...over });
const turnOn = async (over: Record<string, string> = {}, as = {}) =>
  send(env, '/settings/updates', { form: form(over), cookie: await cookie(as) });
const turnOff = (over: Record<string, string> = {}) => send(env, '/settings/updates/delete', { form: form(over) });
type Stored = { sections: { updates?: { off?: true; setBy: unknown; gateLost?: unknown } } };
const stored = () => objects.storage(1).data.get('repo:10') as Stored | undefined;
const block = async () =>
  /Dependency updates<\/span>.*?<\/details>/s.exec(await (await send(env, '/settings?installation=1')).text())?.[0] ?? '';
const read = async () => (await repositorySettings(env, 1, [{ id: 10, fullName: 'Acme/one' }]))[0]?.updates;
const saveFiling = () => putSection(1, objects.store(), { id: 10, fullName: 'Acme/one' }, 'filing', { workflow: 'ci.yml' });

test('it is off by default, and the card shows the gate, the rules and the model suggestion', async () => {
  const text = await block();
  assert.match(text, /data-slot="badge"[^>]*>Off</);
  assert.ok(text.includes('Off. Turn it on below.'));
  assert.ok(text.includes('Not saved'));
  assert.ok(text.includes('You can add them with Nibfin MCP'));
  assert.ok(text.includes('Plus never reads or changes your Proposal'));
  assert.ok(text.includes('Use Sonnet or a stronger model for the Scope stage'));
  assert.match(text, /<input type="checkbox"[^>]*name="added"[^>]*value="yes"/);
  assert.match(text, /<input type="checkbox"[^>]*required/);
  assert.ok(text.includes('Turn on'));
  assert.ok(!text.includes('Turn off'));
  assert.ok(text.includes('<textarea readOnly=""') || text.includes('<textarea readonly=""'));
  assert.ok(text.includes('Dependency upgrade rules'));
  assert.ok(text.includes('Every direct dependency, major versions included'));
  assert.ok(text.includes('Anything that did not follow the Proposal before the upgrade gets its own separate Issue.'));
  assert.ok(!/R13\./.test(text));
  assert.ok(UPGRADE_RULES.includes(LANGUAGE_GOAL) && text.includes('The language version the project declares is the latest long-term support line'));
  assert.equal(UPGRADE_RULES.split('\n').filter((line) => /^\d\. /.test(line)).length, 15);
  assert.deepEqual(await read(), { state: 'off', owner: null, choice: null, paused: false, gateLost: null });
});

test('a saved Run filing workflow is shown on the card', async () => {
  await saveFiling();
  assert.ok((await block()).includes('Saved: ci.yml'));
});

test('it is not turned on without the tick, and nothing is called', async () => {
  const answer = await turnOn({ added: 'no' });
  assert.equal(answer.status, 400);
  assert.ok((await answer.text()).includes('Proposal before turning this on'));
  assert.equal(github.calls.length, 0);
  assert.equal(objects.sent.length, 0);
});

test('with neither gate it is refused, naming both, and nothing is stored', async () => {
  github.answers.set(CONFIG, file({ verify: {} }));
  const answer = await turnOn();
  assert.equal(answer.status, 409);
  const text = await answer.text();
  assert.ok(text.includes('test stage'));
  assert.ok(text.includes('Run filing'));
  assert.equal(stored(), undefined);
});

test('a missing settings file with no filing workflow is refused too', async () => {
  github.answers.set(CONFIG, () => Response.json({}, { status: 404 }));
  assert.equal((await turnOn()).status, 409);
});

test('a test stage is a gate, and it is stored with the admin', async () => {
  assert.equal((await turnOn()).status, 303);
  assert.deepEqual(stored()?.sections.updates?.setBy, { id: 5, login: 'alice' });
  const token = github.calls.find((call) => call.route === 'POST /app/installations/1/access_tokens');
  assert.deepEqual(JSON.parse(token?.body ?? '{}'), { repository_ids: [10], permissions: { contents: 'read' } });
  const text = await block();
  assert.match(text, /data-slot="badge"[^>]*>On</);
  assert.match(text, /Set by alice on/);
  assert.ok(text.includes('Take over'));
  assert.ok(text.includes('Turn off'));
  assert.equal((await read())?.state, 'on');
  assert.deepEqual((await read())?.owner, { id: 5, login: 'alice' });
});

test('a saved Run filing workflow is a gate without a test stage', async () => {
  github.answers.set(CONFIG, file({ verify: {}, waitForCi: true }));
  await saveFiling();
  assert.equal((await turnOn()).status, 303);
  assert.ok(stored()?.sections.updates);
});

test('a settings file that cannot be read gives 502 and nothing is stored', async () => {
  github.answers.set(CONFIG, () => Response.json({}, { status: 500 }));
  assert.equal((await turnOn()).status, 502);
  assert.equal(stored(), undefined);
  github.answers.set(CONFIG, WITH_TEST);
  github.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 500 }));
  assert.equal((await turnOn()).status, 502);
  assert.equal(stored(), undefined);
});

test('a missing App configuration answers 503', async () => {
  env = environment(objects, { GITHUB_APP_ID: '' });
  assert.equal((await turnOn()).status, 503);
});

test('a store failure answers 500', async () => {
  objects.failing.add('* put-section');
  assert.equal((await turnOn()).status, 500);
  assert.equal((await turnOff()).status, 500);
});

test('turning it off stores the off choice and needs no tick or gate', async () => {
  await turnOn();
  github.calls.length = 0;
  assert.equal((await turnOff({ added: 'no' })).status, 303);
  assert.equal(github.calls.some((call) => call.route.includes('contents')), false);
  assert.equal(stored()?.sections.updates?.off, true);
  assert.match(await block(), /data-slot="badge"[^>]*>Off</);
  assert.deepEqual((await read())?.owner, null);
});

test('only an admin of the repository, from this site, changes it', async () => {
  for (const change of [turnOn, turnOff]) {
    assert.equal((await change({ repository: '12' })).status, 403);
    assert.equal((await change({ repository: '' })).status, 400);
  }
  assert.equal((await send(env, '/settings/updates', { form: form(), origin: 'https://evil.example' })).status, 403);
  assert.equal(objects.sent.length, 0);
});

test('a pause of the enabling admin shows Paused, and a take-over by another admin clears it', async () => {
  await turnOn();
  objects.storage(1).data.set('paused:updates:10', 5);
  const text = await block();
  assert.match(text, /data-slot="badge"[^>]*>Paused</);
  assert.ok(text.includes('alice, who turned this on, was not an admin of this repository at the last check. Another admin can take over.'));
  assert.equal((await read())?.paused, true);
  await turnOn({}, { userId: 6, login: 'bob' });
  assert.ok(!objects.keys(1).includes('paused:updates:10'));
  assert.match(await block(), /data-slot="badge"[^>]*>On</);
  assert.deepEqual((await read())?.owner, { id: 6, login: 'bob' });
});

test('a pause that names someone else does not pause it', async () => {
  await turnOn();
  objects.storage(1).data.set('paused:updates:10', 9);
  assert.equal((await read())?.paused, false);
});

test('a recorded gate loss shows Stopped, and a take-over with the gate clears it', async () => {
  await turnOn();
  const entry = objects.storage(1).data.get('repo:10') as { sections: { updates: object } };
  Object.assign(entry.sections.updates, { gateLost: { missing: ['verify-test', 'filing'], at: '2026-12-20T10:00:00.000Z' } });
  const text = await block();
  assert.match(text, /data-slot="badge"[^>]*>Stopped</);
  assert.ok(text.includes('Stopped: the test gate was lost on 2026-12-20 10:00 UTC.'));
  assert.ok(text.includes('a verification line with a test stage, or a workflow saved under Run filing'));
  assert.deepEqual((await read())?.gateLost, { missing: ['verify-test', 'filing'], at: '2026-12-20T10:00:00.000Z' });
  await turnOn();
  assert.equal(stored()?.sections.updates?.gateLost, undefined);
  assert.match(await block(), /data-slot="badge"[^>]*>On</);
});

test('the gate and the state are read from what is stored', () => {
  assert.deepEqual(gateOf({ verificationLine: true, testStage: true }, undefined), { gate: 'verify' });
  assert.deepEqual(gateOf({ verificationLine: true, testStage: false }, { workflow: 'ci.yml' }), { gate: 'filing' });
  assert.deepEqual(gateOf({ verificationLine: true, testStage: false }, { workflow: '' }), { missing: ['verify-test', 'filing'] });
  assert.deepEqual(gateOf({ verificationLine: false, testStage: false }, null), { missing: ['verify-test', 'filing'] });
  const setBy = { id: 5, login: 'alice' };
  assert.equal(updatesState({ off: true, setBy, setAt: 'x' }, 5).state, 'off');
  assert.equal(updatesState({ off: true, setBy, setAt: 'x' }, 5).paused, false);
});

test('a turn-on stays within the request budget', async () => {
  await turnOn();
  assert.ok(github.calls.length <= 10);
  assert.ok(objects.sent.length <= 2);
});

test('a removal deletes the section and the pause', async () => {
  await turnOn();
  objects.storage(1).data.set('paused:updates:10', 5);
  await finishRemoval(1, objects.store(), 'all', []);
  assert.ok(!objects.keys(1).some((key) => key === 'repo:10' || key.startsWith('paused:updates')));
});

for (const [name, config, expected] of [
  ['a test stage with a workflow', { verify: { test: { workflow: 'ci.yml' } } }, [true, true]],
  ['a test stage with a command', { verify: { test: { run: 'npm test' } } }, [true, true]],
  ['a verification line without a test stage', { verify: { build: { run: 'make' } } }, [true, false]],
  ['`waitForCi: true` with a test stage', { waitForCi: true, verify: { test: { workflow: 'ci.yml' } } }, [false, false]],
  ['an empty test stage', { verify: { test: { workflow: '', run: 7 } } }, [true, false]],
  ['a test stage that is not an object', { verify: { test: 'npm test' } }, [true, false]],
  ['no verification line', { note: 'x' }, [false, false]],
] as const) {
  test(`the gate reader tells ${name}`, async () => {
    github.answers.set(CONFIG, file(config));
    const read = await readNibfinConfig('token', 'Acme/one');
    assert.deepEqual(read.ok && [read.data.verificationLine, read.data.testStage], expected);
  });
}

test('the gate reader tells nothing declared for a missing file or text that is not JSON', async () => {
  const none = { ok: true, data: { verificationLine: false, testStage: false } };
  github.answers.set(CONFIG, () => Response.json({}, { status: 404 }));
  assert.deepEqual({ ...await readNibfinConfig('token', 'Acme/one') }, { ...none, status: 404 });
  github.answers.set(CONFIG, () => Response.json({ content: Buffer.from('not json').toString('base64') }));
  assert.deepEqual({ ...await readNibfinConfig('token', 'Acme/one') }, { ...none, status: 200 });
  github.answers.set(CONFIG, () => Response.json({}, { status: 500 }));
  assert.equal((await readNibfinConfig('token', 'Acme/one')).ok, false);
});
