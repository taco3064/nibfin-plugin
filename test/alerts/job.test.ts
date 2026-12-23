import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { MAX_TRIES } from '../../src/filing/job.ts';
import { turnOff } from '../../src/settings/store.ts';
import { payload, pull, REPO, SETTER, sha, TITLE, World } from './helpers.ts';

let world: World;

beforeEach(async () => {
  world = new World();
  await world.enable();
});

const off = () => turnOff(1, world.objects.store(), { id: 10, fullName: REPO }, 'codeql', SETTER);

/** Delivers the payloads and runs the job to its end. */
async function file(...bodies: unknown[]) {
  for (const body of bodies) await world.deliver(body);
  return world.run();
}

test('alerts of one analysis open one request, and later ones are comments on it', async () => {
  assert.deepEqual(await world.deliver(payload()), [202, 'accepted']);
  await world.deliver(payload({ number: 2 }));
  assert.equal(world.calls.length, 0);
  const steps = await world.run();
  assert.ok(steps.every((count) => count < 50));
  const [request] = world.requests();
  assert.equal(world.requests().length, 1);
  assert.deepEqual(request?.labels, ['request']);
  assert.deepEqual(request?.assignees, ['alice']);
  assert.match(request?.body ?? '', /^<!-- nibfin-plus:codeql [0-9a-f-]+ -->\nCodeQL raised/);
  assert.match(request?.body ?? '', /Alert 1:[\s\S]+Alert 2:/);
  assert.equal(world.storage.data.size, 0);
  assert.deepEqual(world.record(), { state: 'filed', version: sha(1) });

  await file(payload({ number: 3 }));
  assert.equal(world.requests().length, 1);
  assert.match(request?.comments[0]?.body ?? '', /New CodeQL alerts[\s\S]+Alert 3:/);

  const token = world.calls.find(({ call }) => call.endsWith('/access_tokens'));
  assert.deepEqual(JSON.parse(token?.body ?? ''), { repository_ids: [10], permissions: { issues: 'write', pull_requests: 'read' } });
});

test('a filed alert is not filed again, until it is raised on another commit', async () => {
  await file(payload());
  const writes = world.writes().length;
  await file(payload(), payload({ action: 'appeared_in_branch' }));
  (world.requests()[0] as { state: string }).state = 'closed';
  await file(payload());
  assert.equal(world.writes().length, writes);
  await file(payload({ action: 'appeared_in_branch', commit_oid: sha(2) }));
  assert.equal(world.requests().length, 2);
});

test('an alert raised again while it waits keeps its place', async () => {
  await world.deliver(payload());
  const first = world.record();
  await world.deliver(payload());
  assert.deepEqual(world.record(), first);
});

test('a dismissed alert is raised again only when a user reopens it', async () => {
  await world.deliver(payload());
  await world.deliver(payload({ action: 'closed_by_user', ref: '', commit_oid: '' }));
  await world.run();
  await file(payload(), payload({ action: 'reopened', commit_oid: sha(2) }));
  assert.deepEqual(world.writes(), []);
  assert.deepEqual(world.record(), { state: 'dismissed' });
  await file(payload({ action: 'reopened_by_user', ref: '', commit_oid: '' }));
  assert.equal(world.requests().length, 1);
});

test('an alert dismissed while the Assignee is found is left out', async () => {
  await world.deliver(payload());
  await world.deliver(payload({ number: 2 }));
  let dismissed = false;
  world.objects.before = async (_, command) => {
    // The second read of the step, after the Assignee is found.
    if (command !== 'waiting-alerts' || dismissed || !world.calls.length) return;
    dismissed = true;
    await world.objects.store().objects.get({ name: '1' }).fetch(new Request('https://plus-installation/', {
      method: 'POST',
      body: JSON.stringify({ command: 'dismiss-alert', function: 'codeql', repositoryId: 10, number: 1 }),
    }));
  };
  await world.run();
  assert.doesNotMatch(world.requests()[0]?.body ?? '', /Alert 1:/);
  assert.match(world.requests()[0]?.body ?? '', /Alert 2:/);
});

test('other tools and branches, and a repository without the setting, store nothing and call nothing', async () => {
  const stored = world.objects.keys(1);
  for (const body of [payload({ tool: 'Scorecard' }), payload({ ref: 'refs/pull/1/merge' }), { ...payload(), installation: {} }]) {
    assert.deepEqual(await world.deliver(body), [200, 'ignored']);
  }
  // The enabling, and one question about the due reads for each of the two events that name a repository.
  assert.deepEqual(world.objects.sent.map(({ command }) => command), ['put-section', 'due-alert-scans', 'due-alert-scans']);
  await world.deliver({ ...payload(), repository: { id: 11, default_branch: 'main' } });
  await world.deliver({ ...payload({ action: 'closed_by_user' }), repository: { id: 11, default_branch: 'main' } });
  assert.deepEqual(world.objects.keys(1), stored);
  assert.equal(world.jobs.commands.length, 0);
  assert.equal(world.calls.length, 0);
});

test('a missing binding drops the delivery, and a failing object is logged', async () => {
  assert.deepEqual(await world.deliver(payload(), { ...world.env, ALERT_JOB: undefined }), [200, 'dropped']);
  world.objects.failing.add('1 raise-alert');
  await world.deliver();
  world.objects.failing.clear();
  world.jobs.failing.add('start');
  await world.deliver();
  world.jobs.failing.clear();
  world.jobs.before = async () => {
    throw new Error('unreachable');
  };
  await world.deliver();
  assert.deepEqual(world.reasons(), ['app-config-missing', 'alert-store-failed', 'alert-job-unreachable', 'alert-job-unreachable']);
});

test('the Assignee is the first of the Issue whose pull request was merged last', async () => {
  world.gate.assignable = new Set(['bob', 'carol']);
  world.gate.addIssue(REPO, { title: 'Earlier', assignees: ['carol'] });
  world.gate.addIssue(REPO, { title: 'Later', assignees: ['bob', 'carol'] });
  world.pulls.set(sha(1), [pull(1, '2026-12-01T00:00:00Z')]);
  world.pulls.set(sha(2), [
    pull(2, '2026-12-02T00:00:00Z'),
    // None of these names an Issue: unmerged, another branch, a fork's branch, a deleted fork.
    { ...pull(9), merged_at: null },
    { ...pull(9, '2026-12-09T00:00:00Z'), head: { ref: 'feature', repo: { id: 10 } } },
    pull(9, '2026-12-09T00:00:00Z', 99),
    { ...pull(9), head: { ref: 'nibfin/issue-9', repo: null } },
  ]);
  await file(payload(), payload({ number: 2, commit_oid: sha(2) }));
  assert.deepEqual(world.requests()[0]?.assignees, ['bob']);
});

const fallbacks: [string, (w: World) => void][] = [
  ['the commit is unknown (404)', (w) => w.answers.set(`GET /repos/${REPO}/commits/${sha(1)}/pulls`, () => Response.json({}, { status: 404 }))],
  ['the commit is unknown (422)', (w) => w.answers.set(`GET /repos/${REPO}/commits/${sha(1)}/pulls`, () => Response.json({}, { status: 422 }))],
  ['no pull request holds the commit', (w) => w.pulls.clear()],
  ['the Issue was deleted', (w) => w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({}, { status: 410 }))],
  ['the Issue is missing', (w) => w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({}, { status: 404 }))],
  ['the Issue was transferred', (w) => w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({ number: 8, assignees: [{ login: 'bob' }] }))],
  ['the number is a pull request', (w) => w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({ number: 1, pull_request: {}, assignees: [{ login: 'bob' }] }))],
  ['the Issue has no Assignee', (w) => w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({ number: 1, assignees: [] }))],
  ['the login cannot be assigned', (w) => w.gate.assignable.clear()],
];

for (const [name, arrange] of fallbacks) {
  test(`the request is assigned to the admin who turned the function on when ${name}`, async () => {
    world.gate.assignable = new Set(['bob']);
    world.gate.addIssue(REPO, { title: 'Delivered', assignees: ['bob'] });
    world.pulls.set(sha(1), [pull(1)]);
    arrange(world);
    await file(payload());
    assert.deepEqual(world.requests()[0]?.assignees, ['alice']);
    assert.deepEqual(world.record(), { state: 'filed', version: sha(1) });
  });
}

test('a read of the commit or the Issue that fails otherwise gives the batch up, and a redelivery files it', async () => {
  world.pulls.set(sha(1), [pull(1)]);
  world.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({}, { status: 500 }));
  await file(payload());
  assert.equal(world.reasons().filter((reason) => reason === 'alerts-retried').length, MAX_TRIES - 1);
  assert.ok(world.reasons().includes('alerts-given-up'));
  assert.equal(world.record(), undefined);
  assert.equal(world.storage.data.size, 0);
  world.answers.clear();
  world.pulls.clear();
  await file(payload());
  assert.equal(world.requests().length, 1);
});

test('nothing is filed once the admin who turned it on is no longer admin', async () => {
  world.answers.set(`GET /repos/${REPO}/collaborators/alice/permission`, () => Response.json({ permission: 'write', user: { id: 5 } }));
  await file(payload());
  assert.ok(world.reasons().includes('alerts-setting-inactive'));
  assert.equal(world.record(), undefined);
  assert.deepEqual(world.writes(), []);
});

test('a permission or token that cannot be read files nothing', async () => {
  for (const route of [`GET /repos/${REPO}/collaborators/alice/permission`, 'POST /app/installations/1/access_tokens']) {
    world.answers.set(route, () => Response.json({}, { status: 422 }));
    await file(payload());
    assert.equal(world.record(), undefined);
    world.answers.clear();
  }
  assert.deepEqual(world.writes(), []);
});

test('missing credentials and a missing binding give the job up', async () => {
  await world.deliver();
  world.env.GITHUB_APP_ID = undefined;
  await world.run();
  assert.equal(world.record(), undefined);
  world.env.GITHUB_APP_ID = '12345';
  await world.deliver();
  world.env.INSTALLATIONS = undefined;
  await world.run();
  assert.equal(world.storage.data.size, 0);
});

test('when the installation object cannot be reached the job ends and the alerts keep waiting', async () => {
  await world.deliver();
  world.objects.failing.add('1 waiting-alerts');
  await world.run();
  assert.equal(world.storage.data.size, 0);
  assert.equal(world.record()?.state, 'waiting');
  world.objects.failing.clear();
  // A batch that cannot be dropped keeps waiting too.
  world.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 500 }));
  world.objects.failing.add('1 settle-alerts');
  await file(payload());
  assert.equal(world.storage.data.size, 0);
  assert.equal(world.record()?.state, 'waiting');
});

test('a step cut off every time is given up without running', async () => {
  await world.deliver();
  const job = world.storage.data.get('job') as object;
  world.storage.data.set('job', { ...job, tries: MAX_TRIES });
  await world.run();
  assert.equal(world.calls.length, 0);
  assert.equal(world.record()?.state, 'waiting');
  // An alarm without a job does nothing.
  await world.job(world.storage).alarm();
});

test('an alert that arrives while the job ends is not left behind', async () => {
  await world.deliver();
  let sent = false;
  world.objects.before = async (_, command) => {
    if (command !== 'settle-alerts' || sent) return;
    sent = true;
    await world.deliver(payload({ number: 2 }));
  };
  await world.run();
  assert.equal(world.record(2)?.state, 'filed');
  assert.equal(world.requests().length, 1);

  // One that arrives during the last read of nothing wakes the job again.
  world.objects.before = async () => {};
  await world.deliver(payload({ number: 3 }));
  await world.step();
  await world.step();
  let late = false;
  world.objects.before = async (_, command) => {
    if (command !== 'waiting-alerts' || late) return;
    late = true;
    await world.job(world.storage).fetch(new Request('https://alert-job/', {
      method: 'POST',
      body: JSON.stringify({ function: 'codeql', installationId: 1, repositoryId: 10 }),
    }));
  };
  await world.step();
  assert.notEqual(world.storage.alarm, null);
  await world.run();
  assert.equal(world.storage.data.size, 0);
});

test('a batch holds at most 20 alerts of at most 4 commits', async () => {
  for (let number = 1; number <= 21; number += 1) await world.deliver(payload({ number }));
  for (let number = 22; number <= 26; number += 1) await world.deliver(payload({ number, commit_oid: sha(number) }));
  const steps = await world.run();
  assert.ok(steps.every((count) => count < 50));
  const request = world.requests()[0];
  assert.equal(request?.body.match(/- Alert /g)?.length, 20);
  assert.deepEqual(request?.comments.map((c) => c.body.match(/- Alert /g)?.length), [4, 2]);
});

test('alerts with long texts are split so that each write holds them', async () => {
  const long = '`'.repeat(500);
  for (let number = 1; number <= 20; number += 1) {
    await world.deliver(payload({ number, alert: { rule: { id: long, severity: long } }, instance: { location: { path: long } } }));
  }
  await world.run();
  const request = world.requests()[0];
  const texts = [request?.body ?? '', ...(request?.comments.map((c) => c.body) ?? [])];
  assert.ok(texts.length > 1);
  assert.ok(texts.every((text) => text.length <= 60000 && !text.includes('(truncated)')));
  assert.equal(texts.join().match(/- Alert /g)?.length, 20);
});

/** A request Plus filed for one alert, ready for the next alert. */
async function filedOnce() {
  await file(payload());
  return world.requests()[0] as NonNullable<ReturnType<World['requests']>[number]>;
}

test('a successor the list does not show yet is commented on', async () => {
  const first = await filedOnce();
  first.state = 'closed';
  await file(payload({ number: 2 }));
  world.gate.unlisted.add(`${REPO}#2`);
  await file(payload({ number: 3 }));
  assert.equal(world.requests().length, 2);
  assert.match(world.requests()[1]?.comments[0]?.body ?? '', /Alert 3:/);
});

test('a successor is commented on while the list still shows the closed request', async () => {
  const first = await filedOnce();
  const stale = { number: 1, title: TITLE, state: 'open', body: '', labels: [{ name: 'request' }] };
  first.state = 'closed';
  await file(payload({ number: 2 }));
  const list = world.gate.rest.bind(world.gate);
  world.gate.rest = (async (method: string, path: string, body?: unknown) => (path.includes('state=open')
    ? { status: 200, data: [stale] }
    : list(method, path, body))) as typeof world.gate.rest;
  await file(payload({ number: 3 }));
  assert.equal(first.comments.length, 0);
  assert.match(world.requests()[1]?.comments[0]?.body ?? '', /Alert 3:/);
});

const gone: [string, (w: World, request: { state: string; title: string; labels: string[] }) => void][] = [
  ['closed', (_, request) => void (request.state = 'closed')],
  ['deleted', (w, request) => {
    request.state = 'closed';
    w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({}, { status: 410 }));
    w.gate.unlisted.add(`${REPO}#1`);
  }],
  ['missing', (w) => {
    w.gate.unlisted.add(`${REPO}#1`);
    w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({}, { status: 404 }));
  }],
  ['transferred', (w) => {
    w.gate.unlisted.add(`${REPO}#1`);
    w.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({ number: 40, title: TITLE, state: 'open', labels: [{ name: 'request' }] }));
  }],
  ['renamed', (w, request) => {
    request.title = 'Something else';
    w.gate.unlisted.add(`${REPO}#1`);
  }],
  ['without its label', (w, request) => {
    request.labels = [];
    w.gate.unlisted.add(`${REPO}#1`);
  }],
];

for (const [name, arrange] of gone) {
  test(`after the request is ${name}, the next alert opens a new one`, async () => {
    const first = await filedOnce();
    arrange(world, first);
    await file(payload({ number: 2 }));
    const created = world.gate.repo(REPO)[1];
    assert.equal(created?.title, TITLE);
    assert.match(created?.body ?? '', /Alert 2:/);
    assert.equal(world.objects.storage(1).data.get('alert-request:codeql:10'), 2);
  });
}

test('a last request that cannot be read fails the step and writes nothing', async () => {
  await filedOnce();
  world.gate.unlisted.add(`${REPO}#1`);
  world.answers.set(`GET /repos/${REPO}/issues/1`, () => Response.json({}, { status: 500 }));
  const writes = world.writes().length;
  await file(payload({ number: 2 }));
  assert.equal(world.writes().length, writes);
  assert.equal(world.record(2), undefined);
});

test('a failed filing is logged and dropped, and a request it names is still remembered', async () => {
  world.gate.dropOnCreate = { labels: true };
  await file(payload());
  assert.ok(world.reasons().includes('alerts-filing-failed'));
  assert.equal(world.record(), undefined);
  assert.equal(world.objects.storage(1).data.get('alert-request:codeql:10'), 1);
  // A list that cannot be read fails the filing too.
  world.answers.set(`GET /repos/${REPO}/issues`, () => Response.json({}, { status: 500 }));
  await file(payload({ number: 2 }));
  assert.equal(world.record(2), undefined);
});

test('a filing with many calls runs in several steps', async () => {
  for (let n = 0; n < 900; n += 1) world.gate.addIssue(REPO, { title: `Other ${n}`, labels: ['request'] });
  const steps = await file(payload());
  assert.ok(steps.length > 3 && steps.every((count) => count < 50));
  assert.equal(world.requests().length, 1);
});

test('a step run again after its alerts were settled writes nothing more', async () => {
  await world.deliver();
  await world.step();
  const writes = world.storage.put.bind(world.storage);
  let failed = false;
  world.storage.put = async (entries) => {
    const job = entries.job as { step?: string } | undefined;
    if (job?.step === 'prepare' && !failed) {
      failed = true;
      throw new Error('cut off');
    }
    return writes(entries);
  };
  await world.run();
  assert.ok(failed);
  assert.equal(world.requests().length, 1);
  assert.deepEqual(world.writes(), [`POST /repos/${REPO}/issues`]);
});

test('a journal that does not fit starts the filing over, and is given up after too many', async () => {
  await world.deliver();
  await world.step();
  const wrong = () => {
    world.storage.data.set('journal:meta', { format: 1, chunks: 1 });
    world.storage.data.set('journal:0', JSON.stringify([{ method: 'GET', path: '/x', kind: 'done', status: 200, data: [] }]));
  };
  wrong();
  await world.step();
  assert.equal((world.storage.data.get('job') as { restarts: number }).restarts, 1);
  assert.equal(world.storage.data.has('journal:meta'), false);
  world.storage.data.set('job', { ...world.storage.data.get('job') as object, restarts: MAX_TRIES });
  await world.run();
  assert.equal(world.record(), undefined);
  assert.deepEqual(world.writes(), []);
});

test('turning the function off before the request is written leaves nothing', async () => {
  await world.deliver();
  await world.step();
  await off();
  await world.run();
  assert.deepEqual(world.writes(), []);
  assert.deepEqual(world.objects.keys(1), ['repo:10']);
  assert.equal(world.storage.data.size, 0);
});

test('turning the function off while the job prepares ends it', async () => {
  await world.deliver();
  let done = false;
  world.objects.before = async (_, command) => {
    if (command !== 'waiting-alerts' || done || !world.calls.length) return;
    done = true;
    await off();
  };
  await world.run();
  assert.deepEqual(world.writes(), []);
  assert.equal(world.storage.data.size, 0);
});

test('alerts without a commit are filed, in the order of their numbers when stored at once', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const without = { commit_oid: '', instance: { commit_sha: null } };
  await world.deliver(payload({ number: 2, ...without }));
  await world.deliver(payload({ number: 1, ...without }));
  await world.run();
  assert.match(world.requests()[0]?.body ?? '', /Alert 1:[\s\S]+Alert 2:/);
  assert.deepEqual(world.record(), { state: 'filed', version: 'none' });
  assert.ok(!world.calls.some(({ call }) => call.includes('/commits/')));
});

test('a token that cannot be minted while writing fails the step, which runs again', async () => {
  await world.deliver();
  await world.step();
  world.answers.set('POST /app/installations/1/access_tokens', () => Response.json({}, { status: 500 }));
  await world.step();
  assert.ok(world.reasons().includes('alerts-retried'));
  assert.deepEqual(world.writes(), []);
  world.answers.clear();
  await world.run();
  assert.equal(world.requests().length, 1);
});
