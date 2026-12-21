import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveState, userOf, type Known } from '../../src/settings/defaults.ts';

const [chooser, recorded, account] = [{ id: 1, login: 'ann' }, { id: 2, login: 'ben' }, { id: 3, login: 'cat' }];
const choice = { setBy: chooser, setAt: '2026-12-10T00:00:00.000Z' };

test('the first of the choice, the recorded person and the personal account decides', () => {
  const table: [Known, string, unknown][] = [
    [{ choice: { ...choice, off: true }, recorded, account }, 'off', null],
    [{ choice, recorded, account }, 'on', chooser],
    [{ recorded, account }, 'on', recorded],
    [{ account }, 'on', account],
    [{ account: null }, 'confirm', null],
    [{}, 'confirm', null],
  ];
  for (const [known, state, owner] of table) assert.deepEqual(resolveState(known), { state, owner }, JSON.stringify(known));
});

test('only a user with an id and a login can own a function', () => {
  assert.deepEqual(userOf({ id: 5, login: 'alice', type: 'User', site_admin: false }), { id: 5, login: 'alice' });
  const others = [
    null,
    undefined,
    { id: 5, login: 'acme', type: 'Organization' },
    { id: 5, login: 'app[bot]', type: 'Bot' },
    { id: 0, login: 'alice', type: 'User' },
    { id: '5', login: 'alice', type: 'User' },
    { id: 5, login: '', type: 'User' },
    { id: 5, type: 'User' },
  ];
  for (const value of others) assert.equal(userOf(value), null, JSON.stringify(value));
});
