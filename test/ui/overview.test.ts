import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Env } from '../../src/index.ts';
import { putNotionAuth, putNotionSection, putSection } from '../../src/settings/store.ts';
import { environment, FakeGitHub, MemoryObjects, send } from '../settings/fake.ts';

let objects: MemoryObjects;
let env: Env;

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  const github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one'], [11, 'two']);
  objects = new MemoryObjects();
  env = environment(objects);
});

const setBy = { id: 5, login: 'alice' };
const setAt = '2026-12-10T00:00:00.000Z';

const page = async () => (await send(env, '/settings?installation=1')).text();

/** One row of the overview, as the repository it links to and `<label> <variant> <text>` of each function. */
const rows = (text: string) => [...(/<h2>Overview<\/h2><ul[^>]*>(.*?)<\/ul>/.exec(text)?.[1] ?? '').matchAll(/<li[^>]*>(.*?)<\/li>/g)].map(([, row = '']) => [
  /<a href="(#[\w-]+)"/.exec(row)?.[1],
  ...[...row.matchAll(/<span [^>]*>([^<]*)<\/span><span data-slot="badge" data-variant="(\w+)"[^>]*>([^<]*)<\/span>/g)]
    .map(([, label, variant, status]) => `${label} ${variant} ${status}`),
]);

test('the overview shows each function of each repository, and holds no form', async () => {
  const store = objects.store();
  const one = { id: 10, fullName: 'Acme/one' };
  await send(env, '/settings/mapping', { form: { function: 'retest', installation: '1', source: '10', target: 'Acme/two' } });
  await putSection(1, store, one, 'filing', { workflow: '.github/workflows/ci.yml', format: 2, setBy, setAt });
  await putNotionAuth(1, store, { accessToken: 'a', refreshToken: 'r', botId: 'bot', workspaceId: 'ws', workspaceName: 'Team', authorizedBy: setBy, authorizedAt: setAt });
  await putNotionSection(1, store, one, { workspaceId: 'ws', botId: 'bot', pageId: 'p', setBy, setAt });
  await putSection(1, store, one, 'proposal', { setBy, setAt });
  await putSection(1, store, one, 'sentry', { organization: 'acme', region: 'us', projectSlug: 'web', clientSecret: 's', setBy, setAt });

  await putSection(1, store, one, 'codeql', { setBy, setAt });
  await putSection(1, store, one, 'dependabot', { setBy, setAt });
  await putSection(1, store, one, 'updates', { setBy, setAt });

  const text = await page();
  assert.deepEqual(rows(text), [
    ['#repository-10', 'Retest success Set', 'Run filing success Set', 'Notion success Set', 'Proposal success On', 'Sentry success Set', 'CodeQL success On', 'Dependencies success On', 'Languages info Confirm', 'Upgrades info Confirm', 'Updates success On'],
    ['#repository-11', 'Retest outline Not set', 'Run filing outline Not set', 'Notion outline Not set', 'Proposal info Confirm', 'Sentry outline Not set', 'CodeQL info Confirm', 'Dependencies info Confirm', 'Languages info Confirm', 'Upgrades info Confirm', 'Updates outline Off'],
  ]);
  const overview = /<h2>Overview<\/h2>.*?<\/ul>/.exec(text)?.[0] ?? '';
  assert.ok(overview && !overview.includes('<form'));
});

test('every form of a repository is inside a disclosure that starts closed', async () => {
  const text = await page();
  for (const block of text.split('id="repository-').slice(1)) {
    assert.equal(block.match(/<details [^>]*>/g)?.length, 10);
    assert.ok(block.includes('<form'));
    assert.ok(!block.replaceAll(/<details .*?<\/details>/gs, '').includes('<form'));
  }
  assert.doesNotMatch(text, /<details [^>]*\bopen\b/);
  assert.ok(text.includes('2 repositories you administer'));
});

test('the Notion block says when there is no connection, and offers to connect', async () => {
  const text = await page();
  assert.ok(text.includes('No Notion connection yet.'));
  assert.ok(text.includes('href="/notion/connect?installation=1"'));
});
