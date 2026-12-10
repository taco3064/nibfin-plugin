import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { MAX_TRIES } from '../../src/filing/job.ts';
import { SPEC_TITLE } from '../../src/proposal/index.ts';
import { listPage } from '../../src/notion/workspace.ts';
import { Budget } from '../../src/settings/budget.ts';
import { finishRemoval, notionTarget } from '../../src/settings/store.ts';
import { APP_TOKEN } from '../settings/fake.ts';
import { auth, blockId, EVENTS_SECRET, NOTION_SECRET, OTHER_PAGE, PAGE, TIME, World, WS } from './fake.ts';

let world: World;
beforeEach(() => {
  world = new World();
});

/** `alice` maps the page to Acme/one in installation 1. */
async function mapped() {
  await world.connect(1);
  await world.map(1, 10, 'Acme/one');
}

const issues = (repository = 'Acme/one') => world.gate.repo(repository);
const body = () => issues()[0]?.body ?? '';
const jobs = () => [...world.jobs.storages.values()];
const permission = (repository: string) => `GET /repos/${repository}/collaborators/alice/permission`;

test('a new request is titled Spec updated, assigned to the setter, and the job keeps nothing', async () => {
  await mapped();
  world.block(1, { text: 'R13.5 Spec sync' });
  assert.equal((await world.event({}, [1])).status, 200);
  const steps = await world.run();
  assert.deepEqual([issues()[0]?.title, issues()[0]?.assignees], [SPEC_TITLE, ['alice']]);
  assert.match(body(), /Changed rules:\n\n```text\nR13\.5\n```/);
  assert.ok(body().includes(`\`\`\`text\n${PAGE}\n${blockId(1)}\n\`\`\``));
  assert.equal(jobs()[0]?.data.size, 0);
  assert.equal(jobs()[0]?.alarm, null);
  assert.ok(steps.every((count) => count <= 36), String(steps));
  assert.ok((steps[0] as number) <= 20);
  for (const secret of ['access-alice', 'refresh-alice', APP_TOKEN, NOTION_SECRET, EVENTS_SECRET, 'Spec sync']) {
    assert.ok(!world.lines().includes(secret), secret);
  }
});

test('each mapping files only into its own repository, read with its own setter\'s connection', async () => {
  await mapped();
  await world.connect(2, { accessToken: 'access-bob', authorizedBy: { id: 6, login: 'bob' } });
  await world.map(2, 20, 'beta/one', { setBy: { id: 6, login: 'bob' } });
  await world.map(1, 11, 'Acme/two', { pageId: OTHER_PAGE });
  world.answers.set('GET /repos/beta/one/collaborators/bob/permission', () => Response.json({ permission: 'admin', user: { id: 6 } }));
  world.block(1, { text: 'R1.1 a' });
  await world.event({}, [1]);
  await world.run();
  assert.deepEqual([issues().length, issues('beta/one').length, issues('Acme/two').length], [1, 1, 0]);
  assert.deepEqual(issues('beta/one')[0]?.assignees, ['bob']);
  const reads = world.calls.filter((c) => c.call.includes('api.notion.com/v1/blocks')).map((c) => c.auth).sort();
  assert.deepEqual(reads, ['Bearer access-alice', 'Bearer access-bob']);

  await world.event({ id: 'evt-2', entity: { id: OTHER_PAGE, type: 'page' } });
  await world.run();
  assert.deepEqual([issues().length, issues('Acme/two').length, issues()[0]?.comments.length], [1, 1, 0]);
});

test('an entry whose section moved, or is gone, files nothing and stays', async () => {
  await mapped();
  world.index(OTHER_PAGE, 1, 10);
  world.index(PAGE, 1, 11);
  await world.event({ entity: { id: OTHER_PAGE, type: 'page' } });
  await world.event({ id: 'evt-2', entity: { id: PAGE, type: 'page' }, workspace_id: 'workspace-2' });
  const steps = await world.run();
  assert.deepEqual(steps, [1]);
  assert.equal(issues().length, 0);
  assert.equal(world.entries().length, 3);
  assert.ok(world.reasons().includes('notion-mapping-stale'));
});

test('more than 40 mappings are all handed off, at most 40 an alarm', async () => {
  for (let id = 100; id < 190; id += 1) world.index(PAGE, 1, id);
  await world.event();
  const storage = world.workspaces.storage(WS);
  const counts: number[] = [];
  while (storage.alarm !== null) {
    const before = world.jobs.commands.length;
    await world.fanOut(storage);
    counts.push(world.jobs.commands.length - before);
  }
  assert.deepEqual(counts, [40, 40, 10]);
  assert.equal(jobs().length, 90);
  assert.deepEqual([...storage.data.keys()].filter((key) => key.startsWith('pending:')), []);
});

test('the oldest event goes first, and a redelivery is recorded once', async () => {
  world.index(PAGE, 1, 10);
  await world.event({ id: 'late', timestamp: '2026-11-28T00:00:00Z' });
  await world.event({ id: 'early' });
  await world.event({ id: 'early' });
  const storage = world.workspaces.storage(WS);
  assert.equal([...storage.data.keys()].filter((key) => key.startsWith('pending:')).length, 2);
  await world.fanOut(storage);
  assert.deepEqual([...world.jobs.storages.keys()], [`${WS}#early#1#10`]);
  assert.notEqual(storage.alarm, null);
  await world.fanOut(storage);
  await world.fanOut(storage);
  assert.equal(storage.alarm, null);
});

test('a failed handoff is thrown for a retry, and a job that runs ignores the repeat', async () => {
  await mapped();
  await world.event();
  const storage = world.workspaces.storage(WS);
  world.jobs.failing.add('start');
  await assert.rejects(world.fanOut(storage), /could not be started/);
  world.jobs.failing.clear();
  await assert.rejects(world.fanOut(storage).then(() => {
    delete world.env.SPEC_SYNC_JOB;
    storage.data.set('pending:x', { workspaceId: WS, event: { id: 'x', pageId: PAGE, timestamp: TIME, type: 't', blockIds: [] }, after: null });
    return world.fanOut(storage);
  }), /SPEC_SYNC_JOB/);

  const job = jobs()[0];
  assert.ok(job);
  const record = structuredClone(job.data.get('job'));
  job.alarm = null;
  const start = new Request('https://job/', { method: 'POST', body: JSON.stringify((record as { input: unknown }).input) });
  await world.job(job).fetch(start);
  assert.deepEqual(job.data.get('job'), record);
  assert.notEqual(job.alarm, null);
});

test('a handoff after the job finished files nothing new', async () => {
  await mapped();
  await world.event();
  await world.run();
  await world.event();
  await world.run();
  assert.deepEqual([issues().length, issues()[0]?.comments.length], [1, 0]);
});

test('an open Proposal updated request is reused, once for each event', async () => {
  await mapped();
  const open = world.gate.addIssue('Acme/one', { title: 'Proposal updated', labels: ['request'], assignees: ['alice'], body: 'A person wrote this.' });
  await world.event();
  await world.run();
  await world.event();
  await world.run();
  assert.equal(issues().length, 1);
  assert.deepEqual([open.title, open.comments.length], ['Proposal updated', 1]);
  // The whole body is read before it is written back.
  assert.match(open.body, /^A person wrote this\.\n\n<!-- nibfin-e2e:proposal-updated /);
});

test('a closed Proposal updated request that carries the event is not filed again', async () => {
  await mapped();
  world.gate.addIssue('Acme/one', {
    title: 'Proposal updated',
    state: 'closed',
    labels: ['request'],
    body: '<!-- nibfin-plus:notion-event evt-1 -->',
  });
  await world.event();
  await world.run();
  assert.equal(issues().length, 1);
  assert.match(world.lines(), /already filed/);
});

test('a long filing continues over several steps and files once', async () => {
  await mapped();
  for (let i = 0; i < 900; i += 1) world.gate.addIssue('Acme/one', { title: 'Other', state: 'closed', labels: ['request'] });
  const open = world.gate.addIssue('Acme/one', { title: 'Other', labels: ['request'] });
  await world.event();
  const steps = await world.run();
  assert.ok(steps.length > 2);
  assert.ok(steps.every((count) => count <= 36), String(steps));
  assert.equal(issues().filter((issue) => issue.title === SPEC_TITLE).length, 1);
  assert.equal(open.comments.length, 0);
  assert.equal(jobs()[0]?.data.size, 0);
});

test('a journal that does not fit starts the filing over, and gives up when it keeps doing so', async () => {
  await mapped();
  await world.event();
  await world.fanOut(world.workspaces.storage(WS));
  const job = jobs()[0];
  assert.ok(job);
  await world.step(job);
  const misfit = () => {
    job.data.set('journal:meta', { format: 2, chunks: 1 });
    job.data.set('journal:0', JSON.stringify([{ method: 'GET', path: '/other', kind: 'done', status: 200, data: [] }]));
  };
  misfit();
  await world.step(job);
  assert.deepEqual([(job.data.get('job') as { restarts: number }).restarts, job.data.has('journal:0')], [1, false]);
  for (let i = 1; i < MAX_TRIES; i += 1) {
    misfit();
    await world.step(job);
  }
  await world.step(job);
  assert.equal(job.data.size, 0);
  assert.ok(world.reasons().includes('spec-sync-given-up'));
  assert.equal(issues().length, 0);
});

test('a failed admin check or token is retried and then given up; a lost permission files nothing', async () => {
  for (const [route, answer] of [
    [permission('Acme/one'), () => Response.json({}, { status: 500 })],
    ['POST /app/installations/1/access_tokens', () => Response.json({}, { status: 422 })],
  ] as const) {
    world = new World();
    await mapped();
    world.answers.set(route, answer);
    await world.event();
    await world.run();
    assert.equal(world.reasons().filter((reason) => reason === 'spec-sync-retried').length, MAX_TRIES - 1);
    assert.equal(jobs()[0]?.data.size, 0);
  }

  world = new World();
  await mapped();
  await world.event();
  await world.fanOut(world.workspaces.storage(WS));
  const job = jobs()[0];
  assert.ok(job);
  await world.step(job);
  // The permission holds when read; the token for the filing is then refused.
  world.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 422 }));
  await world.step(job);
  assert.ok(world.reasons().includes('spec-sync-retried'));

  world = new World();
  await mapped();
  world.answers.set(permission('Acme/one'), () => Response.json({ permission: 'write', user: { id: 5 } }));
  await world.event();
  await world.run();
  assert.ok(world.reasons().includes('notion-mapping-inactive'));
  assert.equal(issues().length, 0);
});

test('a step cut off too often, or a job already gone, ends without work', async () => {
  await mapped();
  await world.event();
  await world.fanOut(world.workspaces.storage(WS));
  const job = jobs()[0];
  assert.ok(job);
  job.data.set('job', { ...job.data.get('job') as object, tries: MAX_TRIES });
  await world.step(job);
  assert.equal(job.data.size, 0);
  assert.equal(await world.step(job), 0);
});

test('a job without its configuration is retried, and without a client it does not refresh', async () => {
  for (const missing of ['GITHUB_APP_ID', 'INSTALLATIONS'] as const) {
    world = new World();
    await mapped();
    await world.event();
    Object.assign(world.env, { [missing]: undefined });
    await world.run();
    assert.ok(world.reasons().includes('spec-sync-given-up'), missing);
  }
  world = new World();
  await mapped();
  delete world.env.NOTION_CLIENT_SECRET;
  world.tokens.clear();
  await world.event({}, [1]);
  await world.run();
  assert.match(body(), /\(not read\)/);
});

test('a filing GitHub refuses is logged and given up', async () => {
  await mapped();
  world.answers.set('GET /repos/Acme/one/issues', () => Response.json({}, { status: 500 }));
  await world.event();
  await world.run();
  assert.ok(world.reasons().includes('spec-failed'));
  assert.equal(jobs()[0]?.data.size, 0);
});

test('the events route ignores other events, rejects unusable ones and fails when it cannot record', async () => {
  for (const over of [{ type: 'page.created' }, { entity: { type: 'database', id: PAGE } }, { entity: { type: 'page', id: 'x' } }, { entity: { type: 'page' } }]) {
    assert.equal((await world.event(over)).status, 200);
  }
  for (const over of [{ id: 'a b' }, { timestamp: 'now' }, { workspace_id: '../x' }, { workspace_id: undefined }]) {
    assert.equal((await world.event(over)).status, 400);
  }
  assert.equal((await world.post('/notion/events', '{}', 'wrong')).status, 401);
  assert.equal(world.workspaces.commands.length, 0);
  world.workspaces.failing.add('dispatch');
  assert.equal((await world.event()).status, 500);
  delete world.env.NOTION_WORKSPACES;
  assert.equal((await world.event()).status, 500);
  assert.equal(world.reasons().at(-1), 'notion-dispatch-failed');
});

test('the legacy route stands down once a saved mapping names its repository', async () => {
  Object.assign(world.env, {
    NOTION_VERIFICATION_TOKEN: 'legacy',
    NOTION_PAGE_ID: PAGE,
    PROPOSAL_REPOSITORY: 'acme/ONE',
    PROPOSAL_ASSIGNEE: 'alice',
  });
  world.answers.set('GET /repos/acme/ONE/installation', () => Response.json({ id: 1 }));
  world.answers.set('POST /app/installations/1/access_tokens', () => Response.json({ token: APP_TOKEN }, { status: 201 }));
  const legacy = (id: string, over: Record<string, unknown> = {}) => world.post('/notion', JSON.stringify({
    id,
    type: 'page.content_updated',
    timestamp: TIME,
    workspace_id: WS,
    entity: { id: PAGE, type: 'page' },
    ...over,
  }), 'legacy');
  const filings = () => world.reasons().filter((reason) => reason.startsWith('proposal-')).length;

  await legacy('a');
  await legacy('b', { workspace_id: undefined });
  assert.equal(filings(), 2);

  await world.connect(2, { authorizedBy: { id: 5, login: 'alice' } });
  await world.map(2, 20, 'beta/one');
  await legacy('c');
  assert.equal(filings(), 3);

  world.workspaces.failing.add('list-page');
  await legacy('d');
  assert.equal(filings(), 4);
  world.workspaces.failing.clear();

  await mapped();
  await legacy('e');
  assert.equal(filings(), 4);
  assert.equal(world.reasons().at(-1), 'notion-legacy-superseded');

  await finishRemoval(1, world.objects.store(), [10], [], [WS]);
  for (let id = 100; id < 106; id += 1) world.index(PAGE, 1, id);
  const before = world.objects.sent.length + world.workspaces.commands.length;
  await legacy('f');
  assert.ok(world.reasons().includes('notion-legacy-check-cut'));
  assert.ok(world.objects.sent.length + world.workspaces.commands.length - before <= 6);
  assert.equal(filings(), 5);
});

test('a token swap keeps the connection of each user apart', async () => {
  await mapped();
  await world.connect(1, { accessToken: 'access-bob', authorizedBy: { id: 6, login: 'bob' } });
  assert.equal(world.objects.keys(1).filter((key) => key.startsWith('notion-auth:')).length, 2);
  assert.deepEqual((world.objects.storage(1).data.get(`notion-auth:${WS}:bot-1:5`)), auth());
});

test('a target needs the setter to own the connection, and a command needs a call left', async () => {
  await mapped();
  const stores = () => ({ objects: world.objects, budget: new Budget(0, 0) });
  await assert.rejects(listPage({ objects: world.workspaces, budget: stores().budget }, WS, PAGE, 1), /budget/);
  assert.ok(await notionTarget(1, world.objects.store(), 10, WS, PAGE));
  world.objects.storage(1).data.set(`notion-auth:${WS}:bot-1:5`, auth({ authorizedBy: { id: 6, login: 'bob' } }));
  assert.equal(await notionTarget(1, world.objects.store(), 10, WS, PAGE), null);
});

test('of open requests under both titles the older one is reused', async () => {
  await mapped();
  const add = (title: string) => world.gate.addIssue('Acme/one', { title, labels: ['request'], assignees: ['alice'] });
  const older = add('Proposal updated');
  const newer = add(SPEC_TITLE);
  await world.event();
  await world.run();
  assert.deepEqual([older.comments.length, newer.comments.length], [1, 0]);

  world.gate.afterWrite = (method) => {
    if (method === 'PATCH') older.title = 'Renamed';
  };
  await world.event({ id: 'evt-2', timestamp: '2026-11-28T00:00:00Z' });
  await world.run();
  assert.match(world.lines(), /title is \\"Renamed\\"/);
});
