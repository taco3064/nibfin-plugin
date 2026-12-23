import assert from 'node:assert/strict';
import { test } from 'node:test';

import worker from '../src/index.ts';

function send(path: string, method = 'GET'): Promise<Response> {
  const request = new Request(`https://nibfin-plus.example${path}`, { method });
  return worker.fetch(request, {}, { waitUntil: () => {} });
}

test('GET /health returns 200 with a fixed body', async () => {
  const response = await send('/health');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
});

test('a query string does not change the health route', async () => {
  const response = await send('/health?probe=1');
  assert.equal(response.status, 200);
});

test('an unknown path returns 404', async () => {
  const response = await send('/unknown');
  assert.equal(response.status, 404);
});

test('another method on /health returns 404', async () => {
  const response = await send('/health', 'POST');
  assert.equal(response.status, 404);
});

test('the paths of the removed Notion and Worker Proposal functions return 404', async () => {
  for (const [method, path] of [
    ['POST', '/notion/events'],
    ['GET', '/notion/connect'],
    ['GET', '/notion/oauth/callback'],
    ['POST', '/settings/notion'],
    ['POST', '/settings/notion/delete'],
    ['POST', '/settings/notion/revoke'],
    ['POST', '/settings/proposal'],
    ['POST', '/settings/proposal/delete'],
  ] as const) {
    assert.equal((await send(path, method)).status, 404, `${method} ${path}`);
  }
});
