import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LANGUAGE_GOAL } from '../../src/ui/upgrade-rules.ts';
import type { Declaration } from '../../src/languages/declarations.ts';
import type { UpgradeData } from '../../src/releases/targets.ts';
import { upgradeFindings } from '../../src/upgrades/decide.ts';
import { upgradeText } from '../../src/upgrades/text.ts';
import { MAX_BODY } from '../../src/filing/types.ts';

export const declared = (language: Declaration['language'], path: string, version: string, over: Partial<Declaration> = {}): Declaration =>
  ({ language, path, version, line: version.split('.').slice(0, language === 'node' || language === 'java' ? 1 : 2).join('.'), top: null, ...over });

export const data = (language: string, target: string, over: Partial<UpgradeData> = {}): UpgradeData => ({
  language,
  readAt: '2026-12-22T00:00:00Z',
  candidates: [],
  support: [{ line: target, end: '2028-04-30' }],
  targets: [{ line: target, since: '2026-12-01T00:00:00Z', notice: 1 }],
  ends: [],
  ...over,
});

test('a declared line older than the target is a new finding, with every declaration of the language', () => {
  const found = upgradeFindings(
    [declared('node', '.nvmrc', '20'), declared('node', '.github/workflows/ci.yml', '22'), declared('node', 'x/.nvmrc', '24'), declared('python', '.python-version', '3.9')],
    [data('node', '24', { support: [{ line: '20', end: '2026-04-30' }, { line: '22', end: '2027-04-30' }, { line: '24', end: '2028-04-30' }], ends: [{ line: '20', end: '2026-04-30', notice: 2 }] })],
    {},
  );
  assert.equal(found.length, 1);
  const [finding] = found;
  assert.equal(finding?.kind, 'new');
  assert.equal(finding?.target, '24');
  assert.equal(finding?.targetEnd, '2028-04-30');
  assert.equal(finding?.declarations.length, 3);
  assert.deepEqual(finding?.lines, [{ line: '20', end: '2026-04-30' }, { line: '22', end: '2027-04-30' }, { line: '24', end: '2028-04-30' }]);
  assert.deepEqual(finding?.ended, ['20']);
  assert.deepEqual(finding?.protectedPaths, ['.github/workflows/ci.yml']);
  assert.equal(finding?.last, null);
});

test('nothing is found at or above the target, without a target, for an unknown language or without declarations', () => {
  assert.deepEqual(upgradeFindings([declared('node', 'a', '24'), declared('node', 'b', '26')], [data('node', '24')], {}), []);
  assert.deepEqual(upgradeFindings([declared('node', 'a', '20')], [data('node', '24', { targets: [] })], {}), []);
  assert.deepEqual(upgradeFindings([declared('node', 'a', '20')], [data('ruby', '3')], {}), []);
  assert.deepEqual(upgradeFindings([], [data('node', '24')], {}), []);
  // Lines are compared by their numbers, not as text.
  assert.deepEqual(upgradeFindings([declared('php', 'a', '8.10')], [data('php', '8.9')], {}), []);
  assert.equal(upgradeFindings([declared('php', 'a', '8.2')], [data('php', '8.10')], {}).length, 1);
});

test('a raised target is raised again only for a declared line that ended since', () => {
  const declarations = [declared('node', 'a', '20'), declared('node', 'b', '22')];
  const record = { at: 'x', request: 7, ends: [] as string[] };
  const raised = { 'node:24': record };
  assert.deepEqual(upgradeFindings(declarations, [data('node', '24')], raised), []);
  // A line ended that nothing declares does not raise it.
  assert.deepEqual(upgradeFindings(declarations, [data('node', '24', { ends: [{ line: '18', end: '2025-04-30', notice: 2 }] })], raised), []);
  const ended = data('node', '24', { ends: [{ line: '20', end: '2026-04-30', notice: 2 }] });
  const [again] = upgradeFindings(declarations, [ended], raised);
  assert.equal(again?.kind, 'again');
  assert.equal(again?.last, 7);
  assert.deepEqual(again?.ended, ['20']);
  // The end was already known when it was raised.
  assert.deepEqual(upgradeFindings(declarations, [ended], { 'node:24': { ...record, ends: ['20'] } }), []);
  // A new target is raised again regardless of the earlier one.
  assert.equal(upgradeFindings(declarations, [data('node', '26')], raised).length, 1);
  // Java has no ends in its data, so it is never raised again.
  assert.deepEqual(upgradeFindings([declared('java', 'a', '17')], [data('java', '25', { support: [{ line: '25', end: null }] })], { 'java:25': record }), []);
});

const java = (path: string, vendor: string | null | undefined) => declared('java', path, '17', { vendor });

test('the request text says what it waits for, lists the lines and files, and ends with the goal and the reminder', () => {
  const [finding] = upgradeFindings(
    [declared('node', '.nvmrc', '20'), declared('node', '.github/workflows/ci.yml', '22'), declared('node', '.nibfin/settings.json', '20')],
    [data('node', '24', { support: [{ line: '20', end: '2026-04-30' }, { line: '22', end: '2027-04-30' }, { line: '24', end: '2028-04-30' }], ends: [{ line: '20', end: '2026-04-30', notice: 2 }] })],
    {},
  );
  const { title, body } = upgradeText(finding as never, null);
  assert.equal(title, 'Language version upgrade: Node.js 24');
  assert.match(body, /declares an older Node\.js line than the upgrade target, the newest long-term support line: Node\.js `24`/);
  assert.ok(body.includes('Remove the `pending` label to start the upgrade; close this Issue to decline it.'));
  assert.ok(body.includes('Nibfin may add a comment that it found no explanation for `pending`. That comment can be ignored.'));
  assert.ok(body.includes('An older `Language version upgrade` request for Node.js that is still open can be closed.'));
  assert.ok(body.includes('may also be named in a `Language security updates: owner action` request'));
  assert.ok(body.includes('- `20`, support ends 2026-04-30\n- `22`, support ends 2027-04-30\n- Target `24`, support ends 2028-04-30'));
  assert.ok(body.includes('### Declared in\n- `.nvmrc`: `20`'));
  assert.ok(body.includes('### Files in protected paths\nA person has to make the new version available for these files first, and remove the old one after the upgrade.\n\n- `.github/workflows/ci.yml`: `22`\n- `.nibfin/settings.json`: `20`'));
  assert.ok(body.includes(`> ${LANGUAGE_GOAL}`));
  assert.ok(body.includes('Add this goal to the project\'s Proposal before removing `pending`.'));
  assert.ok(body.endsWith('the Owner has to update it there.'));
  assert.ok(!/R\d+\.\d+/.test(body));
});

test('a language without long-term support says newest stable line, and a Go minimum says what it is', () => {
  const [finding] = upgradeFindings([declared('go', 'go.mod', '1.21', { minimum: true })], [data('go', '1.26', { support: [{ line: '1.26', end: null }] })], {});
  const { title, body } = upgradeText(finding as never, null);
  assert.equal(title, 'Language version upgrade: Go 1.26');
  assert.ok(body.includes('the newest stable line: Go `1.26`'));
  assert.ok(body.includes('- `go.mod`: `1.21` (the `go` line)'));
  assert.ok(body.includes('also states the lowest Go version the module\'s users need'));
  assert.ok(!body.includes('support ends'));
});

test('Java names the vendor shown, and asks for a license check only for Oracle or no vendor, never judging payment', () => {
  const texts = (declarations: Declaration[]) => {
    const [finding] = upgradeFindings(declarations, [data('java', '25', { support: [{ line: '25', end: null }] })], {});
    return upgradeText(finding as never, null).body;
  };
  const free = texts([java('a', 'Eclipse Temurin'), java('b', 'Amazon Corretto')]);
  assert.ok(free.includes('The declarations show this Java vendor: Eclipse Temurin, Amazon Corretto.'));
  assert.ok(!free.includes('Check the license'));
  for (const body of [texts([java('a', 'Oracle')]), texts([java('a', null)]), texts([java('a', undefined), java('b', 'Eclipse Temurin')])]) {
    assert.ok(body.includes('Check the license of the new Java version for the vendor before the upgrade. Free OpenJDK builds, such as Eclipse Temurin, are available.'));
    assert.ok(!/pay|paid|fee|cost/i.test(body.replace(LANGUAGE_GOAL, '')));
  }
  assert.ok(texts([java('a', null)]).includes('shown this Java vendor: none') === false);
  assert.ok(texts([java('a', null)]).includes('this Java vendor: none.'));
  assert.ok(texts([java('a', null)]).includes('- `a`: `17` (vendor not shown)'));
});

test('a long list of files is cut to fit the body', () => {
  const files = Array.from({ length: 3000 }, (_, at) => declared('node', `packages/${'p'.repeat(40)}${at}/.nvmrc`, '20'));
  const [finding] = upgradeFindings(files, [data('node', '24')], {});
  const { body } = upgradeText(finding as never, null);
  assert.ok(body.length <= MAX_BODY - 200);
  assert.match(body, /- and \d+ more files/);
  assert.ok(body.endsWith('the Owner has to update it there.'));
});

test('several ended lines are listed oldest first', () => {
  const [found] = upgradeFindings(
    [declared('node', 'a', '22'), declared('node', 'b', '20')],
    [data('node', '24', { ends: [{ line: '22', end: '2027-04-30', notice: 3 }, { line: '20', end: '2026-04-30', notice: 2 }] })],
    {},
  );
  assert.deepEqual(found?.ended, ['20', '22']);
});
