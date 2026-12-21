import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dependabotDelivery } from '../../src/alerts/dependabot.ts';
import { requestText } from '../../src/alerts/text.ts';
import type { DependabotAlert } from '../../src/alerts/types.ts';
import { dependabotPayload as payload } from './helpers.ts';

const raised = (body: unknown): DependabotAlert => {
  const delivery = dependabotDelivery(body);
  assert.ok(delivery.kind === 'raise');
  return delivery.alert as DependabotAlert;
};

test('only the listed fields of an open alert are kept', () => {
  assert.deepEqual(dependabotDelivery(payload()), {
    kind: 'raise',
    reopened: false,
    alert: {
      number: 1,
      url: 'https://github.com/Acme/one/security/dependabot/1',
      ghsa: 'GHSA-c2qf-rxjj-qqgw',
      cve: 'CVE-2022-25883',
      package: 'left-pad',
      ecosystem: 'npm',
      severity: 'high',
      range: '< 1.3.1',
      patched: '1.3.1',
      manifest: 'web/package-lock.json',
      commit: null,
    },
  });
});

test('an open reopened alert is raised, whatever time of an earlier dismissal it still carries', () => {
  for (const [action, stale] of [['reopened', 'dismissed_at'], ['auto_reopened', 'auto_dismissed_at']] as const) {
    const delivery = dependabotDelivery(payload({ action, alert: { [stale]: '2026-12-01T00:00:00Z' } }));
    assert.ok(delivery.kind === 'raise' && delivery.reopened);
  }
});

test('a raising action of an alert that is not open is ignored', () => {
  for (const action of ['created', 'reopened', 'auto_reopened']) {
    for (const state of ['dismissed', 'auto_dismissed', 'fixed', undefined]) {
      assert.deepEqual(dependabotDelivery(payload({ action, alert: { state } })), { kind: 'ignore' });
    }
  }
});

test('manual and automatic dismissals dismiss the alert', () => {
  for (const action of ['dismissed', 'auto_dismissed']) {
    assert.deepEqual(dependabotDelivery(payload({ action, number: 4 })), { kind: 'dismiss', number: 4 });
  }
});

test('other actions, and a delivery without a usable number, are ignored', () => {
  const ignored = [
    ...['fixed', 'withdrawn', 'reintroduced', 'assignees_changed', 'toString'].map((action) => payload({ action })),
    payload({ number: 0 }),
    payload({ action: 'dismissed', alert: { number: 'one' } }),
    { ...payload(), action: 7 },
    {},
    null,
  ];
  for (const body of ignored) assert.deepEqual(dependabotDelivery(body), { kind: 'ignore' });
});

test('missing and unusable values are not given, and ids must match their form in full', () => {
  const alert = raised(payload({
    alert: {
      html_url: 'https://evil.example/x',
      dependency: null,
      security_advisory: { ghsa_id: 'GHSA-c2qf-rxjj-qqgw/../x', cve_id: null },
      security_vulnerability: { severity: ` a\n# b ${'x'.repeat(600)}`, first_patched_version: null },
    },
  }));
  assert.ok(alert.severity?.startsWith('a # b x'));
  assert.ok((alert.severity?.length ?? 0) <= 500);
  assert.deepEqual({ ...alert, severity: null }, {
    number: 1,
    url: null,
    ghsa: null,
    cve: null,
    package: null,
    ecosystem: null,
    severity: null,
    range: null,
    patched: null,
    manifest: null,
    commit: null,
  });
  assert.equal(raised(payload({ alert: { security_advisory: { cve_id: 'CVE-2026-1)' } } })).cve, null);
});

test('the request links the advisory and says what Dependabot does not cover', () => {
  const alert = raised(payload());
  const bare = { ...alert, number: 2, url: null, ghsa: null, cve: null, package: 'a`b', patched: null };
  const { title, body, comment } = requestText('dependabot', [alert, bare]);
  assert.equal(title, 'Dependency vulnerabilities');
  assert.ok(body.startsWith('Dependabot raised these alerts for the repository\'s dependencies.\n\n- Alert 1: https://github.com/'));
  assert.ok(body.includes([
    '  - Advisory: GHSA [GHSA-c2qf-rxjj-qqgw](https://github.com/advisories/GHSA-c2qf-rxjj-qqgw), CVE [CVE-2022-25883](https://nvd.nist.gov/vuln/detail/CVE-2022-25883)',
    '  - Package: `left-pad`, ecosystem `npm`',
    '  - Severity: `high`',
    '  - Vulnerable versions: `< 1.3.1`',
    '  - Patched version: `1.3.1`',
    '  - Manifest: `web/package-lock.json`',
  ].join('\n')));
  assert.ok(body.includes('- Alert 2: link not given\n  - Advisory: GHSA not given, CVE not given\n  - Package: ``a`b``'));
  assert.ok(body.includes('  - Patched version: none given'));
  assert.ok(body.endsWith('\n\nDependabot alerts do not cover language toolchains and standard libraries, for example the Go standard library. Those need the project\'s own version updates.'));
  assert.ok(comment.startsWith('New Dependabot alerts:\n\n- Alert 1:'));
  assert.ok(!comment.includes('toolchains'));
  assert.ok(!body.includes('not kept'));
});
