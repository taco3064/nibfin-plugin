import assert from 'node:assert/strict';
import { test } from 'node:test';

import { codeqlDelivery } from '../../src/alerts/codeql.ts';
import { requestText } from '../../src/alerts/text.ts';
import type { CodeqlAlert } from '../../src/alerts/types.ts';
import { payload, sha } from './helpers.ts';

const raised = (body: unknown): CodeqlAlert => {
  const delivery = codeqlDelivery(body);
  assert.ok(delivery.kind === 'raise');
  return delivery.alert as CodeqlAlert;
};

test('only the listed fields of a CodeQL alert on the default branch are kept', () => {
  assert.deepEqual(codeqlDelivery(payload()), {
    kind: 'raise',
    reopened: false,
    alert: {
      number: 1,
      url: 'https://github.com/Acme/one/security/code-scanning/1',
      rule: 'js/sql-injection',
      severity: 'high',
      path: 'src/db.ts',
      line: 7,
      commit: sha(1),
    },
  });
  for (const action of ['appeared_in_branch', 'reopened']) assert.equal(codeqlDelivery(payload({ action })).kind, 'raise');
});

test('a user reopening names no ref or commit, which come from the most recent instance', () => {
  const body = payload({ action: 'reopened_by_user', ref: '', commit_oid: '', instance: { commit_sha: sha(9).toUpperCase() } });
  const delivery = codeqlDelivery(body);
  assert.ok(delivery.kind === 'raise' && delivery.reopened);
  assert.equal(delivery.alert.commit, sha(9));
  assert.equal(codeqlDelivery(payload({ ref: '', instance: { ref: 'refs/heads/other' } })).kind, 'ignore');
});

test('other tools, branches, pull requests, states and actions are ignored', () => {
  const ignored = [
    payload({ tool: 'Scorecard' }),
    payload({ tool: 'Scorecard', action: 'closed_by_user' }),
    payload({ ref: 'refs/heads/feature' }),
    payload({ ref: 'refs/pull/3/merge' }),
    payload({ action: 'fixed' }),
    payload({ alert: { state: 'dismissed' } }),
    payload({ alert: { state: 'fixed' } }),
    payload({ alert: { dismissed_at: '2026-12-01T00:00:00Z' } }),
    payload({ alert: { number: 0 } }),
    { ...payload(), action: 7 },
    { ...payload(), repository: {} },
    {},
    null,
  ];
  for (const body of ignored) assert.deepEqual(codeqlDelivery(body), { kind: 'ignore' });
});

test('a dismissal counts on any branch', () => {
  const body = payload({ action: 'closed_by_user', ref: '', number: 4, instance: { ref: 'refs/heads/other' } });
  assert.deepEqual(codeqlDelivery(body), { kind: 'dismiss', number: 4 });
});

test('missing and unusable values are not given, and text is one short line', () => {
  const alert = raised(payload({
    commit_oid: 'main',
    alert: { html_url: 'https://evil.example/x', rule: { id: ` a\n# b\u2028c ${'x'.repeat(600)}`, severity: 'warning' } },
    instance: { commit_sha: 3, location: { path: '  ', start_line: 'one' } },
  }));
  assert.equal(alert.rule?.startsWith('a # b c x'), true);
  assert.ok((alert.rule?.length ?? 0) <= 500);
  assert.deepEqual({ ...alert, rule: null }, {
    number: 1,
    url: null,
    rule: null,
    severity: 'warning',
    path: null,
    line: null,
    commit: null,
  });
});

test('payload text is in code spans its backticks cannot close', () => {
  const alert = raised(payload({ alert: { rule: { id: '`a``b' } }, instance: { location: { path: 'a`b', start_line: 7 } } }));
  const { title, body, comment } = requestText('codeql', [alert, { ...alert, number: 2, url: null, path: null, line: null, commit: null }]);
  assert.equal(title, 'CodeQL alerts');
  assert.ok(body.startsWith('CodeQL raised these alerts on the default branch.\n\n- Alert 1: https://github.com/'));
  assert.ok(body.includes('  - Rule: ``` `a``b ```\n  - Severity: not given\n  - File and line: ``a`b``, line 7'));
  assert.ok(body.includes('- Alert 2: link not given'));
  assert.ok(body.includes('  - File and line: not given, line not given\n  - Commit: not given'));
  assert.ok(comment.startsWith('New CodeQL alerts on the default branch:\n\n- Alert 1:'));
});
