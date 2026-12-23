import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { LanguageRecords } from '../../src/settings/languages.ts';
import { OWNER_TITLE, ownerText } from '../../src/languages/owner-text.ts';
import { requestText } from '../../src/languages/text.ts';
import type { Group } from '../../src/languages/affected.ts';
import { REPO, World } from './helpers.ts';

let world: World;

const WORKFLOW = '.github/workflows/ci.yml';
const gomod = (text: string) => `module example.com/x\n\ngo ${text}\n`;
const goData = (advisories: unknown[]) => ({ language: 'go', readAt: '2026-12-22T00:00:00Z', releases: [], lines: [], advisories });
const advisory = (id: string, introduced: string, fixed: string | null) => ({
  id,
  revision: 'x',
  ranges: [{ component: 'stdlib', introduced, fixed }],
  fixVersions: fixed ? [fixed] : [],
  link: `https://pkg.go.dev/vuln/${id}`,
  cves: ['CVE-2026-1'],
  severity: 'high',
  notice: 1,
});

beforeEach(async () => {
  world = new World();
  await world.enable();
});

const check = async () => {
  assert.equal((await world.wake()).status, 202);
  return world.run();
};
const owner = () => world.gate.repo(REPO).filter((issue) => issue.title === OWNER_TITLE);

test('a go.mod version inside an advisory range is raised in the automatic request, once', async () => {
  world.languages = [goData([advisory('GO-2026-1', '1.22.0', '1.22.5')])];
  world.files.set('go.mod', gomod('1.22.2'));
  await check();
  const [request] = world.requests();
  assert.ok(request?.body?.includes('### Go `1.22.2`'));
  assert.ok(request?.body?.includes('Upgrade to `1.22.5`, the fixed version of the `1.22` line.'));
  assert.ok(request?.body?.includes('- `GO-2026-1`, fixed in `1.22.5`: https://pkg.go.dev/vuln/GO-2026-1. CVE: CVE-2026-1. Severity: high.'));
  assert.deepEqual(world.recordKeys(), ['language-request:10', 'language:10:go:GO-2026-1']);
  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
});

test('a line without a fix goes to the owner action request, once per line', async () => {
  world.languages = [goData([advisory('GO-2026-1', '0', '1.26.12')])];
  world.files.set('go.mod', gomod('1.25.3'));
  world.files.set('app/Dockerfile', 'FROM golang:1.25.4\n');
  await check();
  assert.equal(world.requests().length, 0);
  const [request] = owner();
  assert.ok(request?.body?.includes('## Version lines without a fix'));
  assert.ok(request?.body?.includes('These security advisories are fixed only on another version line.'));
  assert.ok(request?.body?.includes('### Go line `1.25`, no fix on this line'));
  assert.ok(request?.body?.includes('- `go.mod` (`1.25.3`)'));
  assert.ok(request?.body?.includes('Fixed from `1.26.12` on a later line.'));
  assert.deepEqual(world.recordKeys(), ['language-ended:10:go:1.25', 'language-owner-request:10']);
  const writes = world.gate.writes.length;
  await check();
  assert.equal(world.gate.writes.length, writes);
});

test('a job record from before the no-fix lines still files in the owner action request', async () => {
  world.languages = [goData([advisory('GO-2026-1', '0', '1.26.12')])];
  world.files.set('go.mod', gomod('1.25.3'));
  assert.equal((await world.wake()).status, 202);
  while ((world.storage.data.get('job') as { step?: string } | undefined)?.step !== 'file') await world.step();
  delete (world.storage.data.get('job') as Record<string, unknown>).unfixed;
  await world.run();
  assert.equal(world.requests().length, 0);
  assert.equal(owner().length, 1);
});

test('a repository with Node.js findings only is unchanged', async () => {
  world.files.set('.nvmrc', 'v24.1.0\n');
  await check();
  assert.equal(world.requests().length, 1);
  assert.equal(owner().length, 0);
});

test('a .NET SDK set in a workflow goes to the owner action request with its fix SDK', async () => {
  world.languages = [{
    language: 'dotnet',
    readAt: '2026-12-22T00:00:00Z',
    lines: [{ line: '8.0', end: '2028-11-10' }],
    advisories: [],
    releases: [{
      version: '8.0.34',
      line: '8.0',
      date: '2026-11-10',
      security: true,
      fixVersions: ['8.0.34'],
      sdks: ['8.0.134', '8.0.428'],
      announcement: 'https://github.com/dotnet/core/blob/main/release-notes/8.0/8.0.34/8.0.34.md',
      cves: [],
      severity: null,
      notice: 1,
    }],
  }];
  world.files.set(WORKFLOW, 'jobs:\n  a:\n    steps:\n      - with:\n          dotnet-version: 8.0.130\n');
  await check();
  const [request] = owner();
  assert.ok(request?.body?.includes('### .NET SDK `8.0.130`'));
  assert.ok(request?.body?.includes('Upgrade to `8.0.134`, the fixed version of the `8.0` line.'));
  assert.ok(request?.body?.includes('- Fixed in SDK `8.0.134` (security release `8.0.34`): https://github.com/dotnet/core'));
});

test('a Java advisory asks for an update later than the newest affected one', async () => {
  world.languages = [{
    language: 'java',
    readAt: '2026-12-22T00:00:00Z',
    lines: [],
    advisories: [],
    releases: [{
      version: '2026-11-17:21',
      line: '21',
      date: '2026-11-17',
      security: true,
      fixVersions: [],
      fixedAfter: '21.0.13.0.3',
      announcement: 'https://openjdk.org/groups/vulnerability/advisories/2026-11-17',
      cves: ['CVE-2026-2'],
      severity: 'high',
      notice: 1,
    }],
  }];
  world.files.set('Dockerfile', 'FROM eclipse-temurin:21.0.13_2-jdk-noble\n');
  await check();
  const [request] = world.requests();
  assert.ok(request?.body?.includes('### Java `21.0.13`'));
  assert.ok(request?.body?.includes('Upgrade to an update of the `21` line later than `21.0.13.0.3`.'));
  assert.ok(request?.body?.includes('- Advisory of 2026-11-17, affects `21.0.13.0.3` and earlier: https://openjdk.org'));
});

test('the records of one request are written in puts of at most 128 keys', async () => {
  const puts: number[] = [];
  const storage = {
    get: async () => new Map(),
    list: async () => new Map(),
    delete: async () => 0,
    deleteAll: async () => {},
    setAlarm: async () => {},
    put: async (entries: Record<string, unknown>) => { puts.push(Object.keys(entries).length); },
  };
  const releases = Array.from({ length: 300 }, (_, at) => ({ language: 'go', version: `GO-2026-${at}` }));
  await new LanguageRecords(storage).record(10, releases, 7);
  assert.deepEqual(puts.sort((a, b) => b - a), [128, 128, 45]);
});

test('the text lists at most 10 declarations and advisories of a no-fix line, and leaves the section out when empty', () => {
  const advisories = Array.from({ length: 12 }, (_, at) => ({
    version: `GO-2026-${at}`,
    date: '',
    fix: '1.26.1',
    announcement: null,
    cves: [],
    severity: null,
    advisory: true as const,
  }));
  const declared = Array.from({ length: 12 }, (_, at) => ({ path: `p${at}/go.mod`, version: '1.25.0' }));
  const { body } = ownerText([], [], [{ language: 'go', line: '1.25', declared, fix: '1.26.1', advisories }]);
  assert.ok(body.includes('- and 2 more\n\nFixed from'));
  assert.ok(body.includes('announcement link not given. CVE: not given. Severity: not given.\n- and 2 more'));
  assert.ok(!ownerText([], []).body.includes('without a fix'));
  const group: Group = { language: 'go', version: '1.25.0', line: '1.25', paths: ['go.mod'], releases: advisories, upgrade: '1.26.1', omitted: 0 };
  assert.ok(requestText([group]).body.includes('### Go `1.25.0`'));
});

const data = (language: string, over: object) => ({ language, readAt: '2026-12-22T00:00:00Z', releases: [], lines: [], advisories: [], ...over });

test('a .python-version inside an advisory range is listed in the automatic request', async () => {
  world.languages = [data('python', { advisories: [{ ...advisory('PSF-2026-1', '3.12.0', '3.12.6'), ranges: [{ component: 'cpython', introduced: '3.12.0', fixed: '3.12.6' }] }] })];
  world.files.set('svc/.python-version', '3.12.4\n');
  await check();
  const [request] = world.requests();
  assert.ok(request?.body?.includes('- `svc/.python-version`'));
  assert.equal(owner().length, 0);
});

test('a global.json SDK below the fix SDK is listed in the automatic request', async () => {
  world.languages = [data('dotnet', {
    lines: [{ line: '8.0', end: '2028-11-10' }],
    releases: [{ version: '8.0.34', line: '8.0', date: '2026-11-10', security: true, fixVersions: ['8.0.34'], sdks: ['8.0.134'], announcement: 'https://github.com/dotnet/core/blob/main/release-notes/8.0/8.0.34/8.0.34.md', cves: [], severity: null, notice: 1 }],
  })];
  world.files.set('global.json', '{ // pinned\n "sdk": { "version": "8.0.130" } }');
  await check();
  const [request] = world.requests();
  assert.ok(request?.body?.includes('### .NET SDK `8.0.130`'));
  assert.ok(request?.body?.includes('- `global.json`'));
});

test('a Go version set in a workflow inside an advisory range goes to the owner action request', async () => {
  world.languages = [goData([advisory('GO-2026-1', '1.27.0', '1.27.5')])];
  world.files.set(WORKFLOW, 'jobs:\n  a:\n    steps:\n      - with:\n          go-version: \'1.27.2\'\n');
  await check();
  assert.equal(world.requests().length, 0);
  assert.ok(owner()[0]?.body?.includes('### Go `1.27.2`'));
});
