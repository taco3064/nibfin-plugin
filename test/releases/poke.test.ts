import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import worker, { type Env } from '../../src/index.ts';

const SECRET = 'poke-test-secret';

let pokes: Request[];
let order: string[];
let logs: string[];
let reply: () => Response | Promise<Response>;

const releases: NonNullable<Env['LANGUAGE_RELEASES']> = {
  idFromName: (name) => ({ name }),
  get: (id) => ({
    fetch: async (request) => {
      assert.deepEqual(id, { name: 'shared' });
      pokes.push(request);
      order.push('poke');
      return reply();
    },
  }),
};

const env = (): Env => ({ GITHUB_WEBHOOK_SECRET: SECRET, LANGUAGE_RELEASES: releases });

async function deliver(event: string, body: string, options: { env?: Env; signed?: boolean } = {}) {
  const signature = `sha256=${createHmac('sha256', options.signed === false ? 'wrong' : SECRET).update(body).digest('hex')}`;
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(
    new Request('https://nibfin-plus.example/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': event, 'X-GitHub-Delivery': 'd-1', 'X-Hub-Signature-256': signature },
      body,
    }),
    options.env ?? env(),
    { waitUntil: (promise) => void pending.push(promise) },
  );
  await Promise.all(pending);
  return response;
}

beforeEach(() => {
  pokes = [];
  order = [];
  logs = [];
  reply = () => new Response('accepted', { status: 202 });
  mock.method(console, 'log', (line: string) => logs.push(line));
});

afterEach(() => mock.restoreAll());

describe('the release poke on GitHub webhooks', () => {
  it('answers a security advisory without a GitHub call and pokes the shared data', async () => {
    const calls: unknown[] = [];
    mock.method(globalThis, 'fetch', (...args: unknown[]) => {
      calls.push(args);
      return Promise.reject(new Error('no GitHub call is expected'));
    });
    const body = JSON.stringify({ action: 'published', security_advisory: { ghsa_id: 'GHSA-xxxx-xxxx-xxxx' } });
    const response = await deliver('security_advisory', body);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ignored');
    assert.deepEqual(calls, []);
    assert.equal(pokes.length, 1);
    assert.deepEqual(logs, []);
  });

  it('pokes after the answer of an ignored event, without a body', async () => {
    const response = await deliver('ping', '{}');
    assert.equal(await response.text(), 'ignored');
    assert.equal(pokes.length, 1);
    assert.equal(pokes[0]?.method, 'POST');
    assert.equal(await pokes[0]?.text(), '');
    assert.deepEqual(logs, []);
  });

  it('pokes after the answer of a removal, whatever its status', async () => {
    const body = JSON.stringify({ action: 'deleted', installation: { id: 5 } });
    const response = await deliver('installation', body);
    assert.equal(response.status, 500);
    assert.equal(pokes.length, 1);
  });

  it('pokes after a retest event is dropped for missing configuration', async () => {
    const body = JSON.stringify({
      action: 'closed',
      issue: { number: 3, labels: [] },
      repository: { id: 9, full_name: 'taco3064/nibfin-e2e' },
      installation: { id: 42 },
    });
    const response = await deliver('issues', body);
    assert.equal(response.status, 200);
    assert.equal(pokes.length, 1);
  });

  it('pokes the matching object after the release object, and stays quiet when it fails', async () => {
    const matching: string[] = [];
    let answer = () => new Response('accepted', { status: 202 });
    const LANGUAGE_MATCH: NonNullable<Env['LANGUAGE_MATCH']> = {
      idFromName: (name) => ({ name }),
      get: (id) => ({
        fetch: async (request) => {
          assert.deepEqual(id, { name: 'shared' });
          matching.push(new URL(request.url).pathname);
          order.push('match');
          return answer();
        },
      }),
    };
    await deliver('ping', '{}', { env: { ...env(), LANGUAGE_MATCH } });
    assert.deepEqual(matching, ['/poke']);
    assert.deepEqual(order, ['poke', 'match']);

    for (const failing of [() => new Response('no', { status: 500 }), () => {
      throw new Error('secret-detail');
    }]) {
      answer = failing;
      logs = [];
      assert.equal(await (await deliver('ping', '{}', { env: { ...env(), LANGUAGE_MATCH } })).text(), 'ignored');
      assert.deepEqual(logs, ['{"reason":"matching-unreachable"}']);
    }

    // Without the release binding, the matching object is still poked.
    matching.length = 0;
    await deliver('ping', '{}', { env: { GITHUB_WEBHOOK_SECRET: SECRET, LANGUAGE_MATCH } });
    assert.deepEqual(matching, ['/poke']);
  });

  it('does not poke an unsigned delivery', async () => {
    const response = await deliver('ping', '{}', { signed: false });
    assert.equal(response.status, 401);
    assert.equal(pokes.length, 0);
  });

  it('does not poke a delivery of a Worker without the secret', async () => {
    const response = await deliver('ping', '{}', { env: { LANGUAGE_RELEASES: releases } });
    assert.equal(response.status, 500);
    assert.equal(pokes.length, 0);
  });

  it('pokes nothing when the binding is missing', async () => {
    const response = await deliver('ping', '{}', { env: { GITHUB_WEBHOOK_SECRET: SECRET } });
    assert.equal(await response.text(), 'ignored');
    assert.deepEqual(logs, []);
  });

  it('logs an unreachable object, and leaves the answer unchanged', async () => {
    for (const failing of [() => new Response('no', { status: 500 }), () => {
      throw new Error('secret-detail');
    }]) {
      reply = failing;
      logs = [];
      const response = await deliver('ping', '{}');
      assert.equal(await response.text(), 'ignored');
      assert.deepEqual(logs, ['{"reason":"releases-unreachable"}']);
    }
  });
});
