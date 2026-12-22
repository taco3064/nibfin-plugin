import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FilingContext } from '../../src/filing/types.ts';
import { openSplit } from '../../src/updates/split.ts';
import { wakeUpdates } from '../../src/updates/trigger.ts';
import { REPO } from './helpers.ts';

const origin = `Origin: https://github.com/${REPO}/issues/3`;
const cross = (issue: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({ event: 'cross-referenced', source: { type: 'issue', issue: { number: 9, state: 'open', ...issue } }, ...over });
const contextOf = (events: unknown[]) => ({ gh: { list: async () => events } }) as unknown as FilingContext;

test('only an open, non-pull-request Issue whose Origin line names the request is a split', async () => {
  const none = [
    cross({ body: null }),
    cross({ body: origin, state: 'closed' }),
    cross({ body: origin, pull_request: true }),
    cross({ body: 'Origin: https://github.com/Acme/one/issues/4' }),
    cross({ body: origin }, { event: 'labeled' }),
    { event: 'cross-referenced', source: { type: 'pull_request', issue: { number: 9, state: 'open', body: origin } } },
    { event: 'cross-referenced' },
  ];
  assert.equal(await openSplit(contextOf(none), REPO, 3), null);
  assert.equal((await openSplit(contextOf([...none, cross({ number: 12, body: `intro\n${origin.replace('Acme', 'ACME')}` })]), REPO, 3))?.number, 12);
});

test('waking needs both bindings', async () => {
  const asked = () => {
    throw new Error('not asked');
  };
  const jobs = { idFromName: () => ({}), get: asked };
  await wakeUpdates({ UPDATES_JOB: jobs }, { installationId: 1, repositoryId: 10, fullName: REPO, trigger: 'verify' });
  assert.ok(true);
});
