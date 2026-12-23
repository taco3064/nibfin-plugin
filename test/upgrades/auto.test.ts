import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Declaration } from '../../src/languages/declarations.ts';
import { autoWaits } from '../../src/upgrades/auto.ts';
import { upgradeFindings, type UpgradeFinding } from '../../src/upgrades/decide.ts';
import type { Gate } from '../../src/settings/updates.ts';
import { upgradeMode } from '../../src/upgrades/mode.ts';
import { upgradeText } from '../../src/upgrades/text.ts';
import { LANGUAGE_GOAL } from '../../src/ui/upgrade-rules.ts';

const declared = (language: string, path: string, version: string, over: Partial<Declaration> = {}): Declaration =>
  ({ language, path, version, line: version.split('.')[0], top: null, ...over }) as Declaration;
const data = (language: string, target: string) => ({
  language,
  readAt: '2026-12-22T00:00:00Z',
  candidates: [],
  support: [{ line: target, end: null }],
  targets: [{ line: target, since: '2026-12-01T00:00:00Z', notice: 1 }],
  ends: [],
});
const find = (declarations: Declaration[], language = 'node', target = '24'): UpgradeFinding =>
  upgradeFindings(declarations, [data(language, target)] as never, {})[0] as UpgradeFinding;
const GATE: Gate = { gate: 'verify' };
const MISSING: Gate = { missing: ['verify-test', 'filing'] };
const kinds = (finding: UpgradeFinding, gate: Gate = GATE) => autoWaits(finding, gate).map(({ kind }) => kind);

test('every condition holding leaves nothing to wait for', () => {
  assert.deepEqual(autoWaits(find([declared('node', '.nvmrc', '20'), declared('node', 'package.json', '20')]), GATE), []);
});

test('a missing test gate waits, and names what is missing', () => {
  assert.deepEqual(autoWaits(find([declared('node', '.nvmrc', '20')]), MISSING), [{ kind: 'gate', missing: ['verify-test', 'filing'] }]);
});

test('only a protected declaration older than the target waits', () => {
  const older = find([declared('node', '.github/workflows/ci.yml', '20'), declared('node', '.nibfin/a.json', '20'), declared('node', '.github/workflows/ci.yml', '22')]);
  assert.deepEqual(autoWaits(older, GATE).filter(({ kind }) => kind === 'protected'), [{ kind: 'protected', paths: ['.github/workflows/ci.yml', '.nibfin/a.json'] }]);
  // A protected file already at the target line is not a reason; the unprotected one is older.
  const current = find([declared('node', '.github/workflows/ci.yml', '24'), declared('node', '.nvmrc', '20')]);
  assert.equal(current.protectedPaths.length, 1);
  assert.deepEqual(kinds(current), ['lines']);
  // A file outside the protected paths with a similar name does not count.
  assert.deepEqual(kinds(find([declared('node', 'docs/.github/workflows/ci.yml', '20')])), []);
});

test('several declared lines wait, since they may be on purpose', () => {
  const found = find([declared('node', 'a', '20'), declared('node', 'b', '22')]);
  assert.deepEqual(autoWaits(found, GATE), [{ kind: 'lines', lines: ['20', '22'] }]);
  assert.deepEqual(kinds(find([declared('node', 'a', '20'), declared('node', 'b', '20.1')])), []);
});

test('Java needs a visible vendor that is not Oracle; other languages ignore vendors', () => {
  const java = (...declarations: Declaration[]) => find(declarations, 'java', '25');
  const at = (path: string, vendor: string | null | undefined) => declared('java', path, '17', { vendor });
  assert.deepEqual(kinds(java(at('a', 'Oracle'))), ['oracle']);
  assert.deepEqual(kinds(java(at('a', 'Oracle'), at('b', 'Eclipse Temurin'))), ['oracle']);
  assert.deepEqual(kinds(java(at('a', null))), ['vendor']);
  assert.deepEqual(kinds(java(at('a', undefined), at('pom.xml', null))), ['vendor']);
  assert.deepEqual(kinds(java(at('a', 'Eclipse Temurin'), at('pom.xml', null))), []);
  assert.deepEqual(kinds(find([declared('node', 'a', '20', { vendor: 'Oracle' })])), []);
});

test('conditions combine in a fixed order', () => {
  const found = find([declared('node', '.nibfin/a.json', '20'), declared('node', 'b', '22')]);
  assert.deepEqual(kinds(found, MISSING), ['gate', 'protected', 'lines']);
});

test('the mode follows the stored choice', () => {
  const choice = { setBy: { id: 5, login: 'alice' }, setAt: 'x' };
  const on = (extra: object | null) => ({ state: 'on' as const, owner: choice.setBy, choice: extra && { ...choice, ...extra }, paused: false });
  assert.equal(upgradeMode(on(null)), 'notify');
  assert.equal(upgradeMode(on({})), 'notify');
  assert.equal(upgradeMode(on({ auto: true })), 'auto');
  assert.equal(upgradeMode({ state: 'off', owner: null, choice: { ...choice, off: true, auto: true } as never, paused: false }), 'off');
  assert.equal(upgradeMode({ state: 'confirm', owner: null, choice: null, paused: false }), 'confirm');
});

test('the request text has three variants, and notify output is the one without waits', () => {
  const found = find([declared('node', '.nibfin/a.json', '20'), declared('node', 'b', '22')]);
  const notify = upgradeText(found, null).body;
  assert.ok(notify.includes('This request waits for a decision.'));
  assert.ok(!notify.includes('Why it waits'));

  const waits = upgradeText(found, autoWaits(found, MISSING)).body;
  // Apart from the added block, the body is the notify body.
  assert.equal(waits.replace(/\n\n### Why it waits.*?(?=\n\nAn older )/s, ''), notify);
  assert.ok(waits.includes('### Why it waits\nAutomatic upgrades are chosen for this repository, but this request waits for a person:'));
  assert.ok(waits.includes('This repository has no automated-test gate now: add a verification line with a test stage, or save a workflow under Run filing in the Plus settings. Then remove `pending`, or close this Issue.'));
  assert.ok(waits.includes('These files in `.github/workflows/` or `.nibfin/` declare an older version: `.nibfin/a.json`. Make the new version available there first, then remove `pending`.'));
  assert.ok(waits.includes('The repository declares several Node.js lines (`20`, `22`), which may be on purpose. Decide whether to upgrade, then remove `pending` or close this Issue.'));
  assert.ok(waits.includes('Add this goal to the project\'s Proposal before removing `pending`.'));

  const java = find([declared('java', 'a', '17', { vendor: 'Oracle' })], 'java', '25');
  assert.ok(upgradeText(java, autoWaits(java, GATE)).body.includes('A declaration names Oracle as the Java vendor. Check the license of the new version, or choose a free OpenJDK build such as Eclipse Temurin, then remove `pending`.'));
  const unseen = find([declared('java', 'a', '17', { vendor: null })], 'java', '25');
  assert.ok(upgradeText(unseen, autoWaits(unseen, GATE)).body.includes('No declaration shows the Java vendor. Check which vendor the project uses and its license for the new version, then remove `pending`.'));

  const start = upgradeText(find([declared('node', 'a', '20')]), []).body;
  assert.ok(start.includes('Automatic upgrades are chosen for this repository and every condition holds, so this request has no `pending` label and its planning starts now.'));
  assert.ok(!start.includes('waits for a decision'));
  assert.ok(!start.includes('Nibfin may add a comment'));
  assert.ok(!start.includes('before removing `pending`'));
  assert.ok(start.includes(`> ${LANGUAGE_GOAL}`));
  assert.ok(start.includes('Add this goal to the project\'s Proposal first, if it is not there yet: the upgrade Issues are planned from this request now.'));
  assert.ok(!start.includes('confirmed is in'));
  for (const body of [upgradeText(find([declared('node', 'a', '20')]), null).body, waits, start]) {
    assert.ok(body.includes(`> ${LANGUAGE_GOAL}`));
    assert.ok(/Add this goal to the project's Proposal (first|before removing `pending`)/.test(body));
  }
  assert.ok(start.includes('### Declared in') && start.includes('An older `Language version upgrade` request'));
  assert.ok(!/R\d+\.\d+/.test(start + waits));
});
