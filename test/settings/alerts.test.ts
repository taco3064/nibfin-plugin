import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Env } from '../../src/index.ts';
import {
  dismissAlert,
  finishRemoval,
  putNotionAuth,
  putNotionSection,
  raiseAlert,
  settleAlerts,
  waitingAlerts,
} from '../../src/settings/store.ts';
import { cookie, environment, FakeGitHub, MemoryObjects, send } from './fake.ts';

let objects: MemoryObjects;
let env: Env;
let github: FakeGitHub;

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two'], [12, 'readonly', false]);
  objects = new MemoryObjects();
  env = environment(objects);
});

const form = (over: Record<string, string> = {}) => ({ function: 'codeql', installation: '1', repository: '10', ...over });
const turnOn = async (over: Record<string, string> = {}, as = {}) =>
  send(env, '/settings/alerts', { form: form(over), cookie: await cookie(as) });
const turnOff = (over: Record<string, string> = {}) => send(env, '/settings/alerts/delete', { form: form(over) });
const stored = () => objects.storage(1).data.get('repo:10') as { sections: { codeql?: { off?: true; setBy: unknown } } } | undefined;
const pageText = async () => (await send(env, '/settings?installation=1')).text();
/** The block of repository 10's CodeQL function. */
const block = async () => /CodeQL alerts<\/span>.*?<\/details>/.exec(await pageText())?.[0] ?? '';

const alert = (number: number, commit: string | null = null) =>
  ({ number, url: null, rule: null, severity: null, path: null, line: null, commit });
const scope = (repositoryId = 10) => ({ function: 'codeql' as const, repositoryId });

test('an admin turns the function on, another takes it over, and turning it off deletes its records', async () => {
  assert.match(await block(), /data-slot="badge"[^>]*>Confirm</);
  assert.equal((await turnOn()).status, 303);
  assert.deepEqual(stored()?.sections.codeql?.setBy, { id: 5, login: 'alice' });
  const on = await block();
  assert.match(on, /data-slot="badge"[^>]*>On</);
  assert.match(on, /Set by alice on/);
  await turnOn({}, { userId: 6, login: 'bob' });
  assert.deepEqual(stored()?.sections.codeql?.setBy, { id: 6, login: 'bob' });
  const store = objects.store();
  await raiseAlert(1, store, scope(), alert(1), false);
  const [waiting] = (await waitingAlerts(1, store, scope())).alerts;
  await settleAlerts(1, store, scope(), [{ number: 1, version: 'none', storedAt: waiting?.storedAt ?? '' }], true, 4);
  assert.deepEqual(objects.keys(1), ['alert-request:codeql:10', 'alert-scan:codeql:10', 'alert:codeql:10:1', 'repo:10']);
  assert.equal((await turnOff()).status, 303);
  assert.deepEqual(objects.keys(1), ['repo:10']);
  assert.equal(stored()?.sections.codeql?.off, true);
  assert.match(await block(), /data-slot="badge"[^>]*>Off</);
});

test('only an admin of the repository, from this site, changes it, and only an alert function', async () => {
  for (const change of [turnOn, turnOff]) {
    assert.equal((await change({ repository: '12' })).status, 403);
    assert.equal((await change({ function: 'proposal' })).status, 400);
    assert.equal((await change({ installation: 'x' })).status, 400);
  }
  assert.equal((await send(env, '/settings/alerts', { form: form(), origin: 'https://evil.example' })).status, 403);
  assert.equal(objects.sent.length, 0);
});

test('a failing object is reported', async () => {
  objects.failing.add('1 put-section');
  assert.equal((await turnOn()).status, 500);
  objects.failing = new Set(['1 turn-off']);
  assert.equal((await turnOff()).status, 500);
});

test('the page lists what the function needs, and asks for the permissions not yet accepted', async () => {
  const none = await block();
  assert.ok(none.includes('CodeQL code scanning is on in the repository.'));
  assert.ok(none.includes('accepted read access to Code scanning alerts and Pull requests.'));
  assert.ok(none.includes('has not accepted: Code scanning alerts, Pull requests.'));
  assert.ok(none.includes('<a href="https://github.com/Acme/one/settings/security_analysis">'));
  assert.ok(!none.includes('/settings/installations/'));

  const answer = (permissions: Record<string, string>, url?: string) => github.answers.set('GET /user/installations', () =>
    Response.json({ installations: [{ id: 1, account: { login: 'Acme' }, permissions, html_url: url }] }));
  answer({ security_events: 'write' }, 'https://github.com/organizations/Acme/settings/installations/1');
  const some = await block();
  assert.ok(some.includes('has not accepted: Pull requests.'));
  assert.ok(some.includes('<a href="https://github.com/organizations/Acme/settings/installations/1">'));
  // It can still be turned on.
  assert.ok(some.includes('action="/settings/alerts"'));
  answer({ security_events: 'read', pull_requests: 'read' }, 'https://evil.example/');
  assert.ok(!(await block()).includes('has not accepted'));
});

test('records are kept only while the function is on, and settling leaves what changed since', async () => {
  const store = objects.store();
  assert.equal(await raiseAlert(1, store, scope(), alert(1), false), 'off');
  await dismissAlert(1, store, scope(), 1);
  await settleAlerts(1, store, scope(), [], true, 3);
  assert.deepEqual(objects.keys(1), []);
  await turnOn();
  await raiseAlert(1, store, scope(), alert(1), false);
  const [first] = (await waitingAlerts(1, store, scope())).alerts;
  const read = { number: 1, version: 'none', storedAt: first?.storedAt ?? '' };
  await raiseAlert(1, store, scope(), alert(1, 'abc'), false);
  await settleAlerts(1, store, scope(), [read], true);
  await settleAlerts(1, store, scope(), [read], false);
  const after = await waitingAlerts(1, store, scope());
  assert.deepEqual(after.alerts.map((entry) => entry.version), ['abc']);
  assert.equal(after.request, null);
  await settleAlerts(1, store, scope(), [], true);
});

test('a removal deletes the records, also of a repository whose Notion section is kept', async () => {
  const store = objects.store();
  const setBy = { id: 5, login: 'alice' };
  const setAt = '2026-12-10T00:00:00.000Z';
  for (const repository of ['10', '11']) {
    await turnOn({ repository });
    await raiseAlert(1, store, scope(Number(repository)), alert(1), false);
    await settleAlerts(1, store, scope(Number(repository)), [], true, 2);
  }
  await putNotionAuth(1, store, { accessToken: 'a', refreshToken: 'r', botId: 'bot', workspaceId: 'ws', workspaceName: 'Team', authorizedBy: setBy, authorizedAt: setAt });
  await putNotionSection(1, store, { id: 10, fullName: 'Acme/one' }, { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt });
  await finishRemoval(1, store, [10], []);
  assert.deepEqual(objects.keys(1).filter((key) => key.startsWith('alert')), ['alert-request:codeql:11', 'alert-scan:codeql:11', 'alert:codeql:11:1']);
  assert.deepEqual(await finishRemoval(1, store, 'all', []), { kept: 1 });
  assert.deepEqual(objects.keys(1), ['repo:10']);
});

test('Dependencies has its own toggle, prerequisites and permission', async () => {
  const dependencies = async () => /Dependency vulnerabilities<\/span>.*?<\/details>/.exec(await pageText())?.[0] ?? '';
  const off = await dependencies();
  assert.match(off, /data-slot="badge"[^>]*>Confirm</);
  assert.ok(off.includes('Dependabot alerts are on in the repository.'));
  assert.ok(off.includes('accepted read access to Dependabot alerts.'));
  assert.ok(off.includes('has not accepted: Dependabot alerts.'));
  assert.ok(off.includes('do not cover language toolchains and standard libraries'));
  github.answers.set('GET /user/installations', () =>
    Response.json({ installations: [{ id: 1, account: { login: 'Acme' }, permissions: { vulnerability_alerts: 'read' } }] }));
  assert.ok(!(await dependencies()).includes('has not accepted'));

  assert.equal((await turnOn({ function: 'dependabot' })).status, 303);
  assert.match(await dependencies(), /data-slot="badge"[^>]*>On</);
  assert.match(await block(), /data-slot="badge"[^>]*>Confirm</);
  assert.equal((await turnOff({ function: 'dependabot' })).status, 303);
  assert.match(await dependencies(), /data-slot="badge"[^>]*>Off</);
});
