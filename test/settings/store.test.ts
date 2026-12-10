import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Budget } from '../../src/settings/budget.ts';
import { legacySections, repositorySettings } from '../../src/settings/index.ts';
import {
  deleteMapping,
  drop,
  finishRemoval,
  getRepositories,
  linkKey,
  mappingKey,
  planRemoval,
  putLink,
  putMapping,
  putSection,
} from '../../src/settings/store.ts';
import { environment, mapping, MemoryObjects } from './fake.ts';

test('what one installation saves is not returned for another', async () => {
  const objects = new MemoryObjects();
  await putSection(1, objects.store(), { id: 10, fullName: 'a/one' }, 'retest', { target: 'a/e2e' });
  await putSection(1, objects.store(), { id: 10, fullName: 'a/one' }, 'sentry', { projectSlug: 'web' });
  await putMapping(1, objects.store(), mapping([1, 10, 'a/one'], [1, 11, 'a/two']));

  const own = await repositorySettings(environment(objects), 1, [{ id: 10, fullName: 'a/one' }]);
  assert.deepEqual(own[0]?.sections.retest, { value: { target: 'a/e2e' }, source: 'stored' });
  assert.deepEqual(own[0]?.sections.sentry, { value: { projectSlug: 'web' }, source: 'stored' });
  assert.equal(own[0]?.mappings.length, 1);

  const other = await repositorySettings(environment(objects), 2, [{ id: 10, fullName: 'a/one' }]);
  assert.deepEqual(other, [{ id: 10, fullName: 'a/one', sections: {}, mappings: [] }]);
});

test('the variables are the operator\'s settings until a stored section replaces them', async () => {
  const objects = new MemoryObjects();
  const env = environment(objects, {
    RETEST_SOURCES: 'o/core, O/Web',
    RETEST_TARGET: 'o/e2e',
    FILING_REPOSITORY: 'o/e2e',
    PLUS_FILING: 'write',
    PROPOSAL_REPOSITORY: 'o/e2e',
    NOTION_PAGE_ID: 'page',
    PROPOSAL_ASSIGNEE: 'o',
    SENTRY_TARGET: 'o/web',
    SENTRY_PROJECT_SLUG: 'site',
  });
  assert.deepEqual(legacySections(env, 'o/web'), { retest: { target: 'o/e2e' }, sentry: { projectSlug: 'site' } });
  assert.deepEqual(legacySections(env, 'O/E2E'), { filing: { workflow: '.github/workflows/e2e.yml', mode: 'write', format: 1 }, notion: { pageId: 'page', assignee: 'o' } });
  assert.deepEqual(legacySections(env, 'x/web'), {});
  assert.deepEqual(legacySections(environment(objects, { RETEST_TARGET: 'o/e2e' }), 'o/core'), {});
  assert.deepEqual(legacySections(environment(objects, { RETEST_SOURCES: 'o/core' }), 'o/core'), {});

  await putSection(1, objects.store(), { id: 10, fullName: 'o/e2e' }, 'filing', { mode: 'log' });
  const [found] = await repositorySettings(env, 1, [{ id: 10, fullName: 'o/e2e' }]);
  assert.deepEqual(found?.sections.filing, { value: { mode: 'log' }, source: 'stored' });
  assert.equal(found?.sections.notion?.source, 'variables');
});

test('settings need the binding, an object call left and an object that answers', async () => {
  const objects = new MemoryObjects();
  const repositories = [{ id: 10, fullName: 'a/one' }];
  await assert.rejects(repositorySettings({}, 1, repositories), /binding/);
  await assert.rejects(repositorySettings(environment(objects), 1, repositories, new Budget(0, 0)), /budget/);
  objects.failing.add('1 get-repositories');
  await assert.rejects(repositorySettings(environment(objects), 1, repositories), /failed/);
});

test('more repositories than one storage call takes are read and removed', async () => {
  const objects = new MemoryObjects();
  const ids = Array.from({ length: 300 }, (_, at) => at + 1);
  for (const id of ids) await putSection(1, objects.store(), { id, fullName: `a/${id}` }, 'retest', id);
  const { repositories } = await getRepositories(1, objects.store(), ids);
  assert.equal(Object.keys(repositories).length, 300);
  await finishRemoval(1, objects.store(), ids, []);
  assert.deepEqual(objects.keys(1), []);
});

test('a mapping is deleted, and its replacement returns what it replaced', async () => {
  const objects = new MemoryObjects();
  const first = mapping([1, 10, 'a/one'], [1, 11, 'a/two']);
  assert.equal(await putMapping(1, objects.store(), first), null);
  assert.deepEqual(await putMapping(1, objects.store(), mapping([1, 10, 'a/one'], [1, 12, 'a/three'])), first);
  assert.equal((await deleteMapping(1, objects.store(), 'retest', 10))?.target.repositoryId, 12);
  assert.equal(await deleteMapping(1, objects.store(), 'retest', 10), null);
});

test('a drop deletes a mapping only while it names the expected target', async () => {
  const objects = new MemoryObjects();
  await putMapping(1, objects.store(), mapping([1, 10, 'a/one'], [3, 30, 'c/new']));
  const key = mappingKey('retest', 10);
  const missing = { key: mappingKey('retest', 99), expectedTarget: { installationId: 3, repositoryId: 30 } };
  for (const expectedTarget of [{ installationId: 2, repositoryId: 30 }, { installationId: 3, repositoryId: 20 }]) {
    assert.deepEqual(await drop(1, objects.store(), { mappings: [{ key, expectedTarget }, missing] }), { deleted: 0, kept: 1 });
  }
  assert.deepEqual(objects.keys(1), [key]);
  const expectedTarget = { installationId: 3, repositoryId: 30 };
  assert.deepEqual(await drop(1, objects.store(), { mappings: [{ key, expectedTarget }] }), { deleted: 1, kept: 0 });
  assert.deepEqual(await drop(1, objects.store(), {}), { deleted: 0, kept: 0 });
});

test('a removal plan reads only, and finishing keeps what is not yet cleaned up elsewhere', async () => {
  const objects = new MemoryObjects();
  const across = mapping([1, 10, 'a/one'], [2, 20, 'b/one']);
  const link = { targetRepositoryId: 11, function: 'sentry', sourceInstallationId: 3, sourceRepositoryId: 30 } as const;
  await putMapping(1, objects.store(), across);
  await putLink(1, objects.store(), link);
  await putSection(1, objects.store(), { id: 10, fullName: 'a/one' }, 'retest', true);
  const before = objects.keys(1);

  assert.deepEqual(await planRemoval(1, objects.store(), 'all'), {
    installations: {
      2: { links: ['link:20:retest:1:10'], mappings: [] },
      3: {
        links: [],
        mappings: [{ key: 'mapping:sentry:30', expectedTarget: { installationId: 1, repositoryId: 11 } }],
      },
    },
    workspaces: {},
  });
  assert.deepEqual(objects.keys(1), before);

  assert.deepEqual(await finishRemoval(1, objects.store(), 'all', []), { kept: 2 });
  assert.deepEqual(objects.keys(1), [linkKey(link), mappingKey('retest', 10)]);
  assert.deepEqual(await finishRemoval(1, objects.store(), [10, 11], []), { kept: 2 });
  assert.deepEqual(await finishRemoval(1, objects.store(), 'all', [2, 3]), { kept: 0 });
  assert.deepEqual(objects.keys(1), []);
});
