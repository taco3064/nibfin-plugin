import assert from 'node:assert/strict';
import { test } from 'node:test';

import worker from '../src/index.ts';

function send(path: string, method = 'GET'): Promise<Response> {
  const request = new Request(`https://nibfin-plus.example${path}`, { method });
  return worker.fetch(request, {}, { waitUntil: () => {} });
}

test('GET and HEAD on the root redirect permanently to the settings page', async () => {
  for (const method of ['GET', 'HEAD']) {
    const response = await send('/', method);
    assert.equal(response.status, 301, method);
    assert.equal(response.headers.get('Location'), '/settings', method);
    assert.equal(response.body, null, method);
    assert.equal(response.headers.get('Set-Cookie'), null, method);
  }
});

test('the redirect from the root does not carry over the query string', async () => {
  const response = await send('/?a=b');
  assert.equal(response.status, 301);
  assert.equal(response.headers.get('Location'), '/settings');
});

test('another method on the root and an unknown path return 404', async () => {
  assert.equal((await send('/', 'POST')).status, 404);
  assert.equal((await send('/unknown')).status, 404);
});
