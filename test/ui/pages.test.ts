import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { createElement } from 'react';

import type { Env } from '../../src/index.ts';
import { putNotionAuth, putNotionSection, putSection } from '../../src/settings/store.ts';
import { page } from '../../src/routes/page.ts';
import { MessagePage } from '../../src/ui/pages/message.tsx';
import { stylesheet } from '../../src/ui/stylesheet.ts';
import { environment, FakeGitHub, MemoryObjects, send } from '../settings/fake.ts';

const CSP = 'default-src \'none\'; form-action \'self\'; style-src \'unsafe-inline\'; font-src \'self\'; img-src \'self\'';

let github: FakeGitHub;
let objects: MemoryObjects;
let env: Env;

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two'], [12, 'readonly', false]);
  objects = new MemoryObjects();
  env = environment(objects);
});

const setBy = { id: 5, login: 'alice' };
const setAt = '2026-12-10T00:00:00.000Z';

/** The badges of the page, as `<variant> <text>` in the order they appear. */
const badges = (text: string) =>
  [...text.matchAll(/<span data-slot="badge" data-variant="(\w+)"[^>]*>([^<]*)<\/span>/g)].map(([, variant, label]) => `${variant} ${label}`);

/** Every form of the page, as its action and the names of the fields it sends. */
const forms = (text: string) => [...text.matchAll(/<form ([^>]*)>(.*?)<\/form>/g)].map(([, attributes = '', body = '']) => {
  assert.match(attributes, /^METHOD="post"/);
  const names = [...body.matchAll(/ name="(\w+)"/g)].map(([, name]) => name);
  return `${/action="([^"]*)"$/.exec(attributes)?.[1]}: ${names.join(' ')}`.trim();
});

test('every kind of answer carries the inlined stylesheet, no script and the closed policy', async () => {
  const answers = [
    await send(env, '/settings'),
    await send(env, '/settings?installation=1'),
    await send(env, '/settings', { cookie: '' }),
    await send(env, '/settings?installation=99'),
    page(400, createElement(MessagePage, { text: 'Refused.' })),
  ];
  for (const answer of answers) {
    assert.equal(answer.headers.get('Content-Security-Policy'), CSP);
    const text = await answer.text();
    assert.ok(text.startsWith('<!doctype html><html lang="en"><head>'));
    assert.ok(text.includes(`<style>${stylesheet}</style>`));
    assert.ok(text.includes('<meta name="viewport" content="width=device-width, initial-scale=1"/>'));
    assert.ok(!text.includes('<script'));
  }
});

test('each disclosure says whether its function is set, and who set it when', async () => {
  const store = objects.store();
  const repository = { id: 10, fullName: 'Acme/one' };
  await putSection(1, store, repository, 'filing', { workflow: '.github/workflows/ci.yml', format: 2 });
  await putSection(1, store, repository, 'proposal', { setBy, setAt });
  await putNotionAuth(1, store, { accessToken: 'a', refreshToken: 'r', botId: 'bot', workspaceId: 'ws', workspaceName: 'Team', authorizedBy: setBy, authorizedAt: setAt });
  await putNotionSection(1, store, repository, { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt });
  await putSection(1, store, repository, 'sentry', { organization: 'acme', region: 'us', projectSlug: 'web', clientSecret: 's', setBy, setAt });

  const text = await (await send(env, '/settings?installation=1')).text();
  const [, one = '', two = ''] = text.split('id="repository-');
  assert.deepEqual(badges(one), ['outline Not set', 'success Set', 'success Set', 'success On', 'success Set', 'info Confirm', 'info Confirm', 'info Confirm', 'info Confirm', 'outline Off']);
  assert.deepEqual(badges(two), ['outline Not set', 'outline Not set', 'outline Not set', 'info Confirm', 'outline Not set', 'info Confirm', 'info Confirm', 'info Confirm', 'info Confirm', 'outline Off']);
  assert.ok(one.includes('>Set by unknown on unknown</p>'));
  assert.equal(one.split('>Set by alice on 2026-12-10 00:00 UTC</p>').length, 4);
  assert.ok(!text.includes(setAt));
});

test('saving buttons are filled, removing ones and signing out only outlined', async () => {
  const store = objects.store();
  await putSection(1, store, { id: 10, fullName: 'Acme/one' }, 'proposal', { setBy, setAt });
  const classes = (text: string, label: string) =>
    new RegExp(`<button data-slot="button" class="([^"]*)">${label}</button>`).exec(text)?.[1] ?? '';
  const installation = await (await send(env, '/settings?installation=1')).text();
  assert.match(classes(installation, 'Turn on'), /\bbg-primary\b/);
  assert.match(classes(installation, 'Turn off'), /\bbg-card text-danger\b/);
  for (const text of [installation, await (await send(env, '/settings')).text()]) {
    assert.doesNotMatch(text.replace(/<style>.*<\/style>/s, ''), /\bbg-(destructive|danger)\b/);
  }
  assert.match(await (await send(env, '/settings')).text(), /<button data-slot="button" class="[^"]*\bbg-card text-foreground\b/);
});

test('every form posts the fields its route reads', async () => {
  const store = objects.store();
  const repository = { id: 10, fullName: 'Acme/one' };
  github.installations = [];
  github.add(1, 'Acme', [10, 'one']);
  await putSection(1, store, repository, 'filing', { workflow: '.github/workflows/ci.yml', format: 2, setBy, setAt });
  await putSection(1, store, repository, 'proposal', { setBy, setAt });
  await putNotionAuth(1, store, { accessToken: 'a', refreshToken: 'r', botId: 'bot', workspaceId: 'ws', workspaceName: 'Team', authorizedBy: setBy, authorizedAt: setAt });
  await putNotionSection(1, store, repository, { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt });
  await putSection(1, store, repository, 'sentry', { organization: 'acme', region: 'us', projectSlug: 'web', clientSecret: 's', setBy, setAt });
  await send(env, '/settings/mapping', { form: { function: 'retest', installation: '1', source: '10', target: 'Acme/one' } });

  assert.deepEqual(forms(await (await send(env, '/settings?installation=1')).text()), [
    '/settings/notion/revoke: installation workspace bot',
    '/settings/mapping/delete: function installation source',
    '/settings/mapping: function installation source target',
    '/settings/filing/delete: installation repository',
    '/settings/filing: installation repository workflow mode format',
    '/settings/notion/delete: installation repository',
    '/settings/notion: installation repository authorization page',
    '/settings/proposal/delete: installation repository',
    '/settings/proposal: installation repository',
    '/settings/sentry/delete: installation repository',
    '/settings/sentry: installation repository organization region project clientSecret apiToken workflow sourceDir siteBase',
    '/settings/alerts: function installation repository',
    '/settings/alerts/delete: function installation repository',
    '/settings/alerts: function installation repository',
    '/settings/alerts/delete: function installation repository',
    '/settings/alerts: function installation repository',
    '/settings/alerts/delete: function installation repository',
    '/settings/alerts: function installation repository',
    '/settings/upgrades/auto: installation repository added',
    '/settings/alerts/delete: function installation repository',
    '/settings/updates: installation repository added',
  ]);
  assert.deepEqual(forms(await (await send(env, '/settings')).text()), ['/logout:']);
});

test('names are escaped wherever they are shown', async () => {
  github.installations = [];
  github.add(1, '<i>"&', [10, '<img src=x>'], [11, '</style><script>', false]);
  await send(env, '/settings/mapping', { form: { function: 'retest', installation: '1', source: '10', target: 'a/b' } });
  const list = await (await send(env, '/settings')).text();
  const installation = await (await send(env, '/settings?installation=1')).text();
  // The one image of a page is the header's logo, whose source is fixed.
  for (const text of [list, installation]) assert.ok(!/<(img|script|i)[\s/>]/i.test(text.replace(/<img src="\/assets\/[^>]*>/, '')));
  assert.ok(installation.includes('&lt;img src=x&gt;') && installation.includes('&lt;/style&gt;&lt;script&gt;'));
});
