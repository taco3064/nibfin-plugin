/*
 * The records of the read of the open alerts that the installation object keeps: when a read is
 * due, how it is claimed, what it writes, what ends and deletes it, and the alarm that wakes jobs.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import type { CodeqlAlert } from '../../src/alerts/types.ts';
import {
  claimAlertScan,
  dueAlertScans,
  finishRemoval,
  PlusInstallation,
  permissionsAccepted,
  putSection,
  raiseAlert,
  raiseReadAlerts,
  releaseAlertScan,
  setPause,
  settleAlerts,
  startAlertScans,
  turnOff,
  waitingAlerts,
  type Store,
} from '../../src/settings/store.ts';
import { RETRY_MS } from '../../src/settings/alert-scans.ts';
import { MemoryObjects } from './fake.ts';
import { JobMemory, Namespace } from '../notion/fake.ts';

const SETTER = { id: 5, login: 'alice' };
const ON = { setBy: SETTER, setAt: '2026-12-10T00:00:00.000Z' };
const scope = (name: 'codeql' | 'dependabot' = 'codeql', repositoryId = 10) => ({ function: name, repositoryId });
const alert = (number: number, commit: string | null = null): CodeqlAlert =>
  ({ number, url: null, rule: null, severity: null, path: null, line: null, commit });
const KEY = 'alert-scan:codeql:10';
const old = () => new Date(Date.now() - RETRY_MS - 1000).toISOString();

let objects: MemoryObjects;
let store: Store;
const data = () => objects.storage(1).data;
const scan = () => data().get(KEY) as Record<string, unknown> | undefined;
const states = (...names: ('codeql' | 'dependabot')[]) => names.map((name) => (data().get(`alert-scan:${name}:10`) as { state?: string } | undefined)?.state);

beforeEach(() => {
  objects = new MemoryObjects();
  store = objects.store();
});

const on = (name: 'codeql' | 'dependabot' = 'codeql') => putSection(1, store, { id: 10, fullName: 'Acme/one' }, name, ON);

test('turning a function on starts its read, and turning it off or saving another section does not', async () => {
  await putSection(1, store, { id: 10, fullName: 'Acme/one' }, 'proposal', ON);
  assert.equal(scan(), undefined);
  assert.equal(objects.storage(1).alarm, null);
  await on();
  assert.deepEqual(scan(), { state: 'start', installationId: 1, fullName: 'Acme/one' });
  assert.notEqual(objects.storage(1).alarm, null);
  await turnOff(1, store, { id: 10, fullName: 'Acme/one' }, 'codeql', SETTER);
  assert.equal(scan(), undefined);
  assert.equal((data().get('repo:10') as { sections: { codeql: { off: boolean } } }).sections.codeql.off, true);
});

test('a start is written for both functions of the named repositories, except one saved off', async () => {
  await turnOff(1, store, { id: 11, fullName: 'Acme/two' }, 'dependabot', SETTER);
  await startAlertScans(1, store, [{ id: 10, fullName: 'Acme/one' }, { id: 11, fullName: 'Acme/two', account: SETTER }]);
  assert.deepEqual(data().get('alert-scan:codeql:10'), { state: 'start', installationId: 1, fullName: 'Acme/one' });
  assert.deepEqual(data().get('alert-scan:codeql:11'), { state: 'start', installationId: 1, fullName: 'Acme/two', account: SETTER });
  assert.deepEqual([...data().keys()].filter((key) => key.startsWith('alert-scan')).sort(), ['alert-scan:codeql:10', 'alert-scan:codeql:11', 'alert-scan:dependabot:10']);
  assert.notEqual(objects.storage(1).alarm, null);
  objects.storage(1).alarm = null;
  await startAlertScans(1, store, []);
  assert.equal(objects.storage(1).alarm, null);
});

test('permissions accepted start the named repositories and leave the tried ones of the others due', async () => {
  data().set('alert-scan:codeql:11', { state: 'pending', stamp: 'a', triedAt: new Date().toISOString() });
  data().set('alert-scan:dependabot:11', { state: 'done' });
  data().set('alert-scan:codeql:12', { state: 'start', installationId: 1 });
  data().set('alert-scan:codeql:10', { state: 'pending', stamp: 'b', triedAt: new Date().toISOString() });
  await permissionsAccepted(1, store, [{ id: 10, fullName: 'Acme/one' }]);
  assert.deepEqual(scan(), { state: 'start', installationId: 1, fullName: 'Acme/one' });
  assert.equal(data().has('alert-scan:codeql:11'), false);
  assert.deepEqual(data().get('alert-scan:dependabot:11'), { state: 'done' });
  assert.equal(data().has('alert-scan:codeql:12'), true);
  // Naming none deletes only the tried ones.
  data().set('alert-scan:codeql:11', { state: 'pending', stamp: 'a', triedAt: new Date().toISOString() });
  await permissionsAccepted(1, store, []);
  assert.equal(data().has('alert-scan:codeql:11'), false);
});

test('a read is due when it never ran, started, or was tried an hour ago and has not ended', async () => {
  const due = async (account: unknown = null) => (await dueAlertScans(1, store, 10, account as never)).due;
  // An organization without a recorded person or a choice has no owner.
  assert.deepEqual(await due(), []);
  assert.deepEqual(await due(SETTER), ['codeql', 'dependabot']);
  assert.equal((await dueAlertScans(1, store, 10, null)).fullName, null);
  await on();
  assert.deepEqual(await due(), ['codeql']);
  assert.equal((await dueAlertScans(1, store, 10, null)).fullName, 'Acme/one');
  const cases: [Record<string, unknown>, boolean][] = [
    [{ state: 'start', installationId: 1, woken: true }, true],
    [{ state: 'done' }, false],
    [{ state: 'pending', stamp: 'a', triedAt: new Date().toISOString() }, false],
    [{ state: 'pending', stamp: 'a', triedAt: old() }, true],
    [{ state: 'filing', stamp: 'a', triedAt: old() }, false],
  ];
  for (const [record, expected] of cases) {
    data().set(KEY, record);
    assert.equal((await due()).includes('codeql'), expected, JSON.stringify(record));
  }
  // A read whose alerts still wait is tried again after the hour, and not before.
  await raiseAlert(1, store, scope(), alert(1), false);
  data().set('alert:codeql:10:1', { ...data().get('alert:codeql:10:1') as object, origin: 'read' });
  data().set(KEY, { state: 'filing', stamp: 'a', triedAt: old() });
  assert.deepEqual(await due(), ['codeql']);
  data().set(KEY, { state: 'filing', stamp: 'a', triedAt: new Date().toISOString() });
  assert.deepEqual(await due(), []);
});

test('a claim is refused while the read is not due or the function is not on, and repeats with its stamp', async () => {
  assert.equal(await claimAlertScan(1, store, scope(), 'a'), 'not-due');
  await on();
  const first = await claimAlertScan(1, store, scope(), 'a');
  assert.deepEqual(first, { owner: SETTER, paused: false, fullName: 'Acme/one', created: false });
  assert.equal(scan()?.state, 'pending');
  assert.deepEqual(await claimAlertScan(1, store, scope(), 'a'), first);
  assert.equal(await claimAlertScan(1, store, scope(), 'b'), 'not-due');
  data().delete(KEY);
  const made = await claimAlertScan(1, store, scope(), 'c');
  assert.equal((made as { created: boolean }).created, true);
  assert.deepEqual(await claimAlertScan(1, store, scope(), 'c'), made);
  await releaseAlertScan(1, store, scope(), 'x');
  assert.equal(scan()?.state, 'pending');
  await releaseAlertScan(1, store, scope(), 'c');
  assert.equal(scan(), undefined);
  await releaseAlertScan(1, store, scope(), 'c');
});

test('the read stores the alerts that have no record, in writes of at most 128 keys, and ends with the last page', async () => {
  await on();
  await claimAlertScan(1, store, scope(), 'a');
  const numbers = Array.from({ length: 300 }, (_, at) => at + 1);
  await raiseAlert(1, store, scope(), alert(1, 'f'.repeat(40)), false);
  data().set('alert:codeql:10:2', { state: 'dismissed' });
  data().set('alert:codeql:10:3', { state: 'filed', version: 'none' });
  assert.equal(await raiseReadAlerts(1, store, scope(), 'a', numbers.map((number) => alert(number, 'b'.repeat(40))), false), 'raised');
  assert.equal(scan()?.state, 'pending');
  const waiting = (await waitingAlerts(1, store, scope())).alerts;
  assert.equal(waiting.length, 298);
  assert.equal(waiting.filter(({ origin }) => origin === 'read').length, 297);
  assert.equal(waiting.find(({ alert: found }) => found.number === 1)?.origin, undefined);
  assert.deepEqual(data().get('alert:codeql:10:2'), { state: 'dismissed' });
  assert.equal(await raiseReadAlerts(1, store, scope(), 'a', [], true), 'raised');
  assert.equal(scan()?.state, 'filing');
  assert.equal(await raiseReadAlerts(1, store, scope(), 'a', [], true), 'stale');
});

test('a read with no alert to file is done, and a read of another stamp or of a function turned off writes nothing', async () => {
  await on();
  await claimAlertScan(1, store, scope(), 'a');
  assert.equal(await raiseReadAlerts(1, store, scope(), 'b', [alert(1)], true), 'stale');
  assert.equal(data().has('alert:codeql:10:1'), false);
  assert.equal(await raiseReadAlerts(1, store, scope(), 'a', [], true), 'raised');
  assert.deepEqual(scan(), { state: 'done' });
  data().set(KEY, { state: 'pending', stamp: 'a', triedAt: new Date().toISOString() });
  await turnOff(1, store, { id: 10, fullName: 'Acme/one' }, 'codeql', SETTER);
  data().set(KEY, { state: 'pending', stamp: 'a', triedAt: new Date().toISOString() });
  assert.equal(await raiseReadAlerts(1, store, scope(), 'a', [alert(1)], true), 'stale');
  assert.equal(data().has('alert:codeql:10:1'), false);
});

test('a pause stops the read that runs, and ending it starts the read, unless the read ends its own', async () => {
  await on();
  // A started read that is not yet claimed is stopped too; nothing is made of nothing, and a finished read stays.
  await setPause(1, store, 'codeql', 10, 5);
  assert.equal(scan()?.state, 'pending');
  assert.equal(data().get('paused:codeql:10'), 5);
  data().set(KEY, { state: 'done' });
  await setPause(1, store, 'codeql', 10, 5);
  assert.deepEqual(scan(), { state: 'done' });
  data().delete(KEY);
  await setPause(1, store, 'codeql', 10, 5);
  assert.equal(scan(), undefined);
  // A tried read gets a new stamp.
  data().set(KEY, { state: 'pending', stamp: 'a', triedAt: old() });
  await setPause(1, store, 'codeql', 10, 5);
  const stamp = (scan() as { stamp: string }).stamp;
  assert.notEqual(stamp, 'a');
  // The read that ends its own pause is not a start; another ending is.
  await setPause(1, store, 'codeql', 10, null, stamp);
  assert.equal(scan()?.state, 'pending');
  assert.equal(data().has('paused:codeql:10'), false);
  await setPause(1, store, 'codeql', 10, 5);
  await setPause(1, store, 'codeql', 10, null, 'other');
  assert.deepEqual(scan(), { state: 'start', installationId: 1, fullName: 'Acme/one' });
  // No pause, no start; and a function that is not an alert function has no read.
  data().set(KEY, { state: 'done' });
  await setPause(1, store, 'codeql', 10, null);
  assert.deepEqual(scan(), { state: 'done' });
  await setPause(1, store, 'proposal', 10, 5);
  await setPause(1, store, 'proposal', 10, null);
  assert.equal(data().has('alert-scan:proposal:10'), false);
  // Without an entry the start has no name.
  data().delete('repo:10');
  await setPause(1, store, 'codeql', 10, 5);
  await setPause(1, store, 'codeql', 10, null);
  assert.deepEqual(scan(), { state: 'start', installationId: 1 });
});

test('read alerts that are given up make the read pending, and filing them all ends it', async () => {
  await on();
  await claimAlertScan(1, store, scope(), 'a');
  await raiseReadAlerts(1, store, scope(), 'a', [alert(1), alert(2)], true);
  assert.equal(scan()?.state, 'filing');
  const waiting = (await waitingAlerts(1, store, scope())).alerts;
  const [one, two] = waiting.map(({ alert: { number }, version, storedAt }) => ({ number, version, storedAt }));
  await settleAlerts(1, store, scope(), [one as never], true);
  assert.equal(scan()?.state, 'filing');
  await settleAlerts(1, store, scope(), [two as never], true);
  assert.deepEqual(scan(), { state: 'done' });

  // Dropped read alerts: the read is pending again with a new stamp.
  data().set(KEY, { state: 'filing', stamp: 'a', triedAt: new Date().toISOString() });
  await raiseAlert(1, store, scope(), alert(7), false);
  data().set('alert:codeql:10:8', { state: 'waiting', version: 'none', alert: alert(8), storedAt: 'x', origin: 'read' });
  const dropped = (await waitingAlerts(1, store, scope())).alerts.map(({ alert: { number }, version, storedAt }) => ({ number, version, storedAt }));
  await settleAlerts(1, store, scope(), dropped.filter(({ number }) => number === 7), false);
  assert.equal((scan() as { stamp: string }).stamp, 'a');
  await settleAlerts(1, store, scope(), dropped.filter(({ number }) => number === 8), false);
  assert.equal(scan()?.state, 'pending');
  assert.notEqual((scan() as { stamp: string }).stamp, 'a');
  // Without a record there is nothing to make pending.
  data().delete(KEY);
  data().set('alert:codeql:10:8', { state: 'waiting', version: 'none', alert: alert(8), storedAt: 'x', origin: 'read' });
  await settleAlerts(1, store, scope(), dropped.filter(({ number }) => number === 8), false);
  assert.equal(scan(), undefined);
});

test('turning off, removing the repository and uninstalling delete the read records', async () => {
  for (const id of [10, 11]) {
    await putSection(1, store, { id, fullName: `Acme/${id}` }, 'codeql', ON);
    await putSection(1, store, { id, fullName: `Acme/${id}` }, 'dependabot', ON);
  }
  await finishRemoval(1, store, [10], []);
  assert.deepEqual(states('codeql', 'dependabot'), [undefined, undefined]);
  assert.equal(data().has('alert-scan:codeql:11'), true);
  await turnOff(1, store, { id: 11, fullName: 'Acme/11' }, 'dependabot', SETTER);
  assert.equal(data().has('alert-scan:dependabot:11'), false);
  assert.equal(data().has('alert-scan:codeql:11'), true);
  await finishRemoval(1, store, 'all', []);
  assert.deepEqual(objects.keys(1), []);
});

/** The installation object with a job namespace that records the wakes it gets. */
function woken() {
  const wakes: { name: string; input: Record<string, unknown> }[] = [];
  const failing = new Set<string>();
  const jobs = new Namespace(() => new JobMemory(), async () => new Response('accepted', { status: 202 }));
  const original = jobs.get.bind(jobs);
  jobs.get = (id: object) => {
    const { name } = id as { name: string };
    return {
      fetch: async (request: Request) => {
        if (failing.has(name)) return new Response('failed', { status: 500 });
        wakes.push({ name, input: await request.clone().json() as Record<string, unknown> });
        return original(id).fetch(request);
      },
    };
  };
  objects.env = { ALERT_JOB: jobs };
  return { wakes, failing };
}

test('the alarm wakes the job of each started read once, and marks it woken', async () => {
  const { wakes } = woken();
  await startAlertScans(1, store, [{ id: 10, fullName: 'Acme/one', account: SETTER }]);
  data().set('alert-scan:codeql:11', { state: 'done' });
  await objects.alarm();
  assert.deepEqual(wakes.map(({ name }) => name).sort(), ['codeql#1#10', 'dependabot#1#10']);
  assert.deepEqual(wakes[0]?.input, { function: 'codeql', installationId: 1, repositoryId: 10, fullName: 'Acme/one', account: SETTER });
  assert.equal((scan() as { woken?: boolean }).woken, true);
  await objects.alarm();
  assert.equal(wakes.length, 2);
});

test('the alarm wakes at most 40 jobs and sets itself again for the rest', async () => {
  const { wakes } = woken();
  await startAlertScans(1, store, Array.from({ length: 30 }, (_, at) => ({ id: at + 100, fullName: `Acme/${at}` })));
  objects.storage(1).alarm = null;
  await objects.alarm();
  assert.equal(wakes.length, 40);
  assert.notEqual(objects.storage(1).alarm, null);
  objects.storage(1).alarm = null;
  await objects.alarm();
  assert.equal(wakes.length, 60);
  assert.equal(objects.storage(1).alarm, null);
});

test('a job that cannot be woken stays not woken and fails the alarm, so that it is run again', async () => {
  const { wakes, failing } = woken();
  await startAlertScans(1, store, [{ id: 10, fullName: 'Acme/one' }]);
  failing.add('dependabot#1#10');
  await assert.rejects(objects.alarm());
  assert.equal(wakes.length, 1);
  assert.equal((scan() as { woken?: boolean }).woken, true);
  assert.equal((data().get('alert-scan:dependabot:10') as { woken?: boolean }).woken, undefined);
  failing.clear();
  await objects.alarm();
  assert.equal((data().get('alert-scan:dependabot:10') as { woken?: boolean }).woken, true);
});

test('the alarm marks only a record that did not change while its job was woken, and needs the binding', async () => {
  const { wakes } = woken();
  await startAlertScans(1, store, [{ id: 10, fullName: 'Acme/one' }]);
  const jobs = objects.env.ALERT_JOB as Namespace<JobMemory>;
  jobs.before = async (name) => {
    if (name !== 'codeql#1#10') return;
    jobs.before = async () => {};
    data().delete(KEY);
    data().set('alert-scan:dependabot:10', { state: 'start', installationId: 1, fullName: 'Acme/new' });
  };
  await objects.alarm();
  assert.equal(wakes.length, 2);
  assert.equal(data().has(KEY), false);
  assert.equal((data().get('alert-scan:dependabot:10') as { woken?: boolean }).woken, undefined);

  await new PlusInstallation({ storage: objects.storage(1) }).alarm();
  assert.equal(wakes.length, 2);
});
