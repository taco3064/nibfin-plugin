import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { createElement } from 'react';

import type { Env } from '../../src/index.ts';
import { putNotionAuth, putNotionSection, putSection } from '../../src/settings/store.ts';
import { page } from '../../src/routes/page.ts';
import { MessagePage } from '../../src/ui/pages/message.tsx';
import { stylesheet } from '../../src/ui/stylesheet.ts';
import { environment, FakeGitHub, MemoryObjects, send } from '../settings/fake.ts';

const CSP = 'default-src \'none\'; form-action \'self\'; style-src \'unsafe-inline\'; font-src \'self\'';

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
    assert.ok(text.startsWith('<!doctype html><html lang="en" data-theme="dark">'));
    assert.ok(text.includes(`<style>${stylesheet}</style>`));
    assert.ok(text.includes('<meta name="viewport" content="width=device-width, initial-scale=1"/>'));
    assert.ok(!text.includes('<script'));
  }
});

test('each section says who set it, that the variables give it, or that nothing does', async () => {
  const store = objects.store();
  const repository = { id: 10, fullName: 'Acme/one' };
  await putSection(1, store, repository, 'filing', { workflow: '.github/workflows/ci.yml', format: 2 });
  await putSection(1, store, repository, 'proposal', { setBy, setAt });
  await putNotionAuth(1, store, { accessToken: 'a', refreshToken: 'r', botId: 'bot', workspaceId: 'ws', workspaceName: 'Team', authorizedBy: setBy, authorizedAt: setAt });
  await putNotionSection(1, store, repository, { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt });
  await putSection(1, store, repository, 'sentry', { organization: 'acme', region: 'us', projectSlug: 'web', clientSecret: 's', setBy, setAt });
  env.RETEST_SOURCES = 'acme/two';
  env.RETEST_TARGET = 'acme/one';
  env.SENTRY_TARGET = 'acme/two';
  env.SENTRY_PROJECT_SLUG = 'site';

  const [, one = '', two = ''] = (await (await send(env, '/settings?installation=1')).text()).split('<section>');
  assert.deepEqual(badges(one), ['outline Not set', 'success Set by unknown', 'success Set by alice', 'success On, set by alice', 'success Set by alice']);
  assert.deepEqual(badges(two), ['info From Worker variables', 'outline Not set', 'outline Not set', 'outline Off', 'info From Worker variables']);
});

test('saving buttons are primary, removing ones destructive and signing out secondary', async () => {
  const store = objects.store();
  await putSection(1, store, { id: 10, fullName: 'Acme/one' }, 'proposal', { setBy, setAt });
  const variant = (text: string, label: string) => new RegExp(`<button data-slot="button" class="[^"]*\\b${label}\\b[^"]*">`).test(text);
  const installation = await (await send(env, '/settings?installation=1')).text();
  assert.ok(variant(installation, 'bg-primary') && variant(installation, 'bg-destructive'));
  assert.ok(variant(await (await send(env, '/settings')).text(), 'bg-secondary'));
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
  ]);
  assert.deepEqual(forms(await (await send(env, '/settings')).text()), ['/logout:']);
});

test('names are escaped wherever they are shown', async () => {
  github.installations = [];
  github.add(1, '<i>"&', [10, '<img src=x>'], [11, '</style><script>', false]);
  await send(env, '/settings/mapping', { form: { function: 'retest', installation: '1', source: '10', target: 'a/b' } });
  env.RETEST_SOURCES = '<i>"&/<img src=x>';
  env.RETEST_TARGET = '"><script>';
  const list = await (await send(env, '/settings')).text();
  const installation = await (await send(env, '/settings?installation=1')).text();
  for (const text of [list, installation]) assert.ok(!/<(img|script|i)[ >]/.test(text));
  assert.ok(installation.includes('&lt;img src=x&gt;') && installation.includes('&lt;/style&gt;&lt;script&gt;'));
});
