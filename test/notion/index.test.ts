/*
 * The page index under concurrency: two requests run at once and are advanced one object call at a
 * time, so that every order of their calls can be driven.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { cookie, send } from '../settings/fake.ts';
import { actor, OTHER_PAGE, PAGE, section, World, WS } from './fake.ts';

/** The calls that read or write what the invariant is about; other calls run at once. */
const GATED = new Set(['put-page', 'put-notion-section', 'delete-notion-section', 'drop', 'get-repositories', 'finish-notion-revoke', 'plan-notion-revoke']);

type Running = { status?: number };

class Stepper {
  private readonly waiting = new Map<string, () => void>();
  private readonly running = new Map<string, Running>();

  constructor(world: World) {
    const gate = async (command: string) => {
      const name = actor.getStore();
      if (name && GATED.has(command)) await new Promise<void>((release) => this.waiting.set(name, release));
    };
    world.objects.before = (_, command) => gate(command);
    world.workspaces.before = (_, command) => gate(command);
  }

  /** Starts a request, which runs until its first gated call. */
  async start(name: string, request: () => Promise<Response>): Promise<void> {
    const state: Running = {};
    this.running.set(name, state);
    void actor.run(name, request).then((response) => {
      state.status = response.status;
    });
    await this.settle(name);
  }

  private async settle(name: string): Promise<void> {
    while (!this.waiting.has(name) && this.running.get(name)?.status === undefined) await setImmediate();
  }

  /** Lets `name` make its next `count` gated calls. */
  async step(name: string, count = 1): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const release = this.waiting.get(name);
      assert.ok(release, `${name} has no call left`);
      this.waiting.delete(name);
      release();
      await this.settle(name);
    }
  }

  /** The requests that still have a call to make. */
  pending(): string[] {
    return [...this.waiting.keys()].sort();
  }

  async finish(...names: string[]): Promise<void> {
    for (const name of names) while (this.waiting.has(name)) await this.step(name);
  }

  status(name: string) {
    return this.running.get(name)?.status;
  }
}

type Actor = { userId: number; login: string };
const alice: Actor = { userId: 5, login: 'alice' };

const post = async (world: World, path: string, form: Record<string, string>, as = alice) =>
  send(world.env, path, { form: { installation: '1', repository: '10', ...form }, cookie: await cookie(as) });
const save = (world: World, page: string, as = alice, bot = 'bot-1') => () =>
  post(world, '/settings/notion', { authorization: `${WS}:${bot}`, page }, as);
const remove = (world: World) => () => post(world, '/settings/notion/delete', {});
const revoke = (world: World) => () => post(world, '/settings/notion/revoke', { workspace: WS, bot: 'bot-1' });

const stored = (world: World) =>
  (world.objects.storage(1).data.get('repo:10') as { sections: { notion?: { pageId: string } } } | undefined)?.sections.notion;
const entry = (pageId: string) => `page:${pageId}:1:10`;

/** The invariant: the page the section names has the section's entry. */
function consistent(world: World, order: string) {
  const page = stored(world)?.pageId;
  if (page) assert.ok(world.entries().includes(entry(page)), order);
}

async function setUp() {
  const world = new World();
  await world.connect(1);
  await world.map(1, 10, 'Acme/one');
  return world;
}

async function filesNext(world: World) {
  world.workspaces.before = async () => {};
  world.objects.before = async () => {};
  await world.event();
  await world.run();
  return world.gate.repo('Acme/one').length;
}

test('a delete racing a re-save of the same page keeps the mapping and its entry', async () => {
  // save put-page, delete section, delete drop, save section, save put-page, delete re-read
  for (const late of [false, true]) {
    const world = await setUp();
    const stepper = new Stepper(world);
    await stepper.start('save', save(world, PAGE));
    await stepper.start('delete', remove(world));
    await stepper.step('save');
    await stepper.step('delete');
    if (!late) {
      await stepper.step('delete');
      await stepper.step('save', 2);
      await stepper.finish('delete');
    } else {
      // The delete's drop and re-read come after the save's trailing put.
      await stepper.step('save', 2);
      await stepper.finish('delete');
    }
    await stepper.finish('save');
    assert.deepEqual([stored(world)?.pageId, world.entries()], [PAGE, [entry(PAGE)]], String(late));
    assert.equal(await filesNext(world), 1);
  }
});

test('a delete that comes after the save\'s section leaves nothing to file', async () => {
  const world = await setUp();
  const stepper = new Stepper(world);
  await stepper.start('save', save(world, PAGE));
  await stepper.start('delete', remove(world));
  await stepper.step('save', 2);
  await stepper.finish('delete', 'save');
  assert.equal(stored(world), undefined);
  assert.equal(await filesNext(world), 0);
});

/** Runs both requests in every order of their gated calls. */
async function everyOrder(requests: (world: World) => Record<string, () => Promise<Response>>, check: (world: World, order: string, stepper: Stepper) => void) {
  const stack: string[][] = [[]];
  let orders = 0;
  while (stack.length) {
    const prefix = stack.pop() as string[];
    const world = await setUp();
    await world.connect(1, { accessToken: 'access-bob', authorizedBy: { id: 6, login: 'bob' }, botId: 'bot-2' });
    const stepper = new Stepper(world);
    for (const [name, request] of Object.entries(requests(world))) await stepper.start(name, request);
    const order = [...prefix];
    for (const name of prefix) await stepper.step(name);
    for (let pending = stepper.pending(); pending.length; pending = stepper.pending()) {
      const [first, ...others] = pending as [string, ...string[]];
      for (const other of others) stack.push([...order, other]);
      order.push(first);
      await stepper.step(first);
    }
    check(world, order.join(' '), stepper);
    orders += 1;
  }
  return orders;
}

test('two saves of one repository at once, in every order, leave the last page its entry', async () => {
  const orders = await everyOrder(
    (world) => ({ p: save(world, PAGE), q: save(world, OTHER_PAGE) }),
    (world, order) => {
      assert.ok(stored(world), order);
      consistent(world, order);
    },
  );
  assert.ok(orders > 20);
});

test('a revoke racing another admin\'s save of the same page keeps that admin\'s entry', async () => {
  const orders = await everyOrder(
    (world) => ({ revoke: revoke(world), save: save(world, PAGE, { userId: 6, login: 'bob' }, 'bot-2') }),
    (world, order, stepper) => {
      assert.deepEqual([stepper.status('revoke'), stepper.status('save')], [303, 303], order);
      assert.equal(stored(world)?.pageId, PAGE, order);
      consistent(world, order);
    },
  );
  assert.ok(orders > 20);
});

test('a save whose own connection is revoked before its section is refused', async () => {
  const world = await setUp();
  world.workspaces.storage(WS).data.clear();
  world.objects.storage(1).data.delete('repo:10');
  const stepper = new Stepper(world);
  await stepper.start('save', save(world, PAGE));
  await stepper.start('revoke', revoke(world));
  await stepper.step('save');
  await stepper.finish('revoke', 'save');
  assert.equal(stepper.status('save'), 409);
  assert.equal(stored(world), undefined);
  assert.equal(await filesNext(world), 0);
});

test('a job between a save\'s first put and its section files nothing and keeps the entry', async () => {
  const world = new World();
  await world.connect(1);
  const stepper = new Stepper(world);
  await stepper.start('save', save(world, PAGE));
  await stepper.step('save');
  await world.event();
  await world.run();
  assert.equal(world.gate.repo('Acme/one').length, 0);
  assert.deepEqual(world.entries(), [entry(PAGE)]);
  await stepper.finish('save');
  await world.event({ id: 'evt-2' });
  await world.run();
  assert.equal(world.gate.repo('Acme/one').length, 1);
  assert.deepEqual(stored(world), { ...section(), setAt: (stored(world) as unknown as { setAt: string }).setAt });
});
