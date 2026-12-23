/* One page of GitHub's list of open alerts: what is kept, how the next page is found, and what fails. */
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { existingPage } from '../../src/alerts/existing.ts';
import { CallFailed } from '../../src/filing/client.ts';
import { dependabotPayload, payload } from './helpers.ts';

let calls: { url: string; auth: string | null }[];
let answer: () => Response;

beforeEach(() => {
  mock.restoreAll();
  calls = [];
  answer = () => Response.json([]);
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get('Authorization') });
    return answer();
  });
});

const withLink = (items: unknown, link: string) => () => Response.json(items, { headers: { Link: link } });

test('the first page of each function is asked for open alerts, 100 at a time, on the default branch', async () => {
  await existingPage('token', 'Acme/one', 'dependabot', null);
  await existingPage('token', 'Acme/one', 'codeql', null);
  assert.deepEqual(calls.map(({ url }) => url), [
    'https://api.github.com/repos/Acme/one/dependabot/alerts?state=open&per_page=100',
    'https://api.github.com/repos/Acme/one/code-scanning/alerts?state=open&tool_name=CodeQL&per_page=100',
  ]);
  assert.equal(calls[0]?.auth, 'Bearer token');
});

test('the alerts are reduced to the fields of a webhook alert, and the next page comes from the Link header', async () => {
  answer = withLink([dependabotPayload({ number: 4 }).alert], '<https://api.github.com/repos/acme/ONE/dependabot/alerts?state=open&per_page=100&after=abc>; rel="next", <https://api.github.com/x>; rel="last"');
  const page = await existingPage('token', 'Acme/one', 'dependabot', null);
  assert.deepEqual(page, {
    alerts: [{
      number: 4,
      url: 'https://github.com/Acme/one/security/dependabot/4',
      ghsa: 'GHSA-c2qf-rxjj-qqgw',
      cve: 'CVE-2022-25883',
      package: 'left-pad',
      ecosystem: 'npm',
      severity: 'high',
      range: '< 1.3.1',
      patched: '1.3.1',
      manifest: 'web/package-lock.json',
      commit: null,
    }],
    next: '/repos/acme/ONE/dependabot/alerts?state=open&per_page=100&after=abc',
  });
  await existingPage('token', 'Acme/one', 'dependabot', (page as { next: string }).next);
  assert.equal(calls[1]?.url, 'https://api.github.com/repos/acme/ONE/dependabot/alerts?state=open&per_page=100&after=abc');
});

test('only open CodeQL alerts of the CodeQL tool are kept, with the commit of the most recent instance', async () => {
  const good = payload({ number: 1 }).alert;
  answer = () => Response.json([
    good,
    { ...good, number: 2, tool: { name: 'Scorecard' } },
    { ...good, number: 3, dismissed_at: '2026-12-01T00:00:00Z' },
    { ...good, number: 4, state: 'fixed' },
    { ...good, number: 'x' },
    null,
  ]);
  const page = await existingPage('token', 'Acme/one', 'codeql', null);
  assert.ok(page !== 'unavailable');
  assert.deepEqual(page.alerts.map(({ number, commit }) => [number, commit]), [[1, '0'.repeat(39) + '1']]);
  assert.equal(page.next, null);
  answer = () => Response.json([dependabotPayload().alert, { ...dependabotPayload().alert, state: 'dismissed' }]);
  assert.equal((await existingPage('token', 'Acme/one', 'dependabot', null) as { alerts: unknown[] }).alerts.length, 1);
});

test('a refused list is unavailable, and any other failure throws', async () => {
  for (const status of [403, 404, 422]) {
    answer = () => Response.json({}, { status });
    assert.equal(await existingPage('token', 'Acme/one', 'dependabot', null), 'unavailable');
  }
  answer = () => Response.json({}, { status: 500 });
  await assert.rejects(existingPage('token', 'Acme/one', 'dependabot', null), CallFailed);
  answer = () => Response.json({ not: 'a list' });
  await assert.rejects(existingPage('token', 'Acme/one', 'dependabot', null), /not a list/);
});

test('a next page that is not the same list on GitHub is never followed', async () => {
  for (const link of [
    '<https://evil.example/repos/Acme/one/dependabot/alerts?after=1>; rel="next"',
    '<https://api.github.com/repos/Acme/other/dependabot/alerts?after=1>; rel="next"',
    '<not a url>; rel="next"',
  ]) {
    answer = withLink([], link);
    await assert.rejects(existingPage('token', 'Acme/one', 'dependabot', null));
  }
});

test('a repository name or stored page that does not belong to the list is refused before any call', async () => {
  await assert.rejects(existingPage('token', 'Acme/one/../x', 'dependabot', null), /not usable/);
  await assert.rejects(existingPage('token', 'Acme/one', 'dependabot', '/repos/Acme/other/dependabot/alerts?after=1'), /not of this list/);
  assert.equal(calls.length, 0);
});
