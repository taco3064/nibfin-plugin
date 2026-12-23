import assert from 'node:assert/strict';
import { test } from 'node:test';

import { declaration, isWorkflow, MAX_WORKFLOWS, MAX_WORKFLOW_BYTES, versionFiles } from '../../src/languages/declarations.ts';
import { MAX_PER_FILE, workflowDeclarations } from '../../src/languages/workflows.ts';

const read = (text: string) => workflowDeclarations('.github/workflows/ci.yml', text);
const sha = (n: number) => n.toString(16).padStart(40, '0');

test('only YAML files directly in the workflows directory are read', () => {
  assert.equal(isWorkflow('.github/workflows/ci.yml'), true);
  assert.equal(isWorkflow('.github/workflows/ci.yaml'), true);
  for (const path of ['.github/workflows/sub/ci.yml', '.github/workflows/ci.txt', '.github/ci.yml', 'x/.github/workflows/ci.yml', `.github/workflows/${'a'.repeat(300)}.yml`]) {
    assert.equal(isWorkflow(path), false, path);
  }
});

test('workflow files are listed after the version files, with their own cap and size limit', () => {
  const tree = [
    { path: '.nvmrc', type: 'blob', sha: sha(1), size: 3 },
    ...Array.from({ length: MAX_WORKFLOWS + 2 }, (_, at) => ({ path: `.github/workflows/w${String(at).padStart(2, '0')}.yml`, type: 'blob', sha: sha(at + 2), size: 10 })),
    { path: '.github/workflows/big.yml', type: 'blob', sha: sha(99), size: MAX_WORKFLOW_BYTES + 1 },
    { path: '.github/workflows/dir/x.yml', type: 'blob', sha: sha(98), size: 1 },
    { path: '.github/workflows/nosize.yml', type: 'blob', sha: sha(97) },
  ];
  const { files, capped } = versionFiles(tree);
  assert.equal(files.length, 1 + MAX_WORKFLOWS);
  assert.deepEqual(files[0], { language: 'node', path: '.nvmrc', sha: sha(1) });
  assert.deepEqual(files[1], { language: null, path: '.github/workflows/w00.yml', sha: sha(2) });
  assert.equal(capped, true);
  assert.equal(versionFiles(tree.slice(0, 3)).capped, false);
});

test('scalar set-up inputs are read, with quotes, comments and list items', () => {
  const found = read([
    'jobs:',
    '  build:',
    '    steps:',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 24.1.0 # pinned',
    '      - uses: shivammathur/setup-php@v2',
    '        with:',
    '          php-version: \'8.3.10\'',
    '      - uses: actions/setup-dotnet@v4',
    '        with:',
    '          dotnet-version: "8.0.404"',
    '      - node-version: 22',
  ].join('\n'));
  assert.deepEqual(found.map(({ language, version, line, top }) => [language, version, line, top]), [
    ['node', '24.1.0', '24', [24, 1, 0]],
    ['php', '8.3.10', '8.3', [8, 3, 10]],
    ['dotnet', '8.0.404', '8.0', [8, 0, 404]],
    ['node', '22', '22', null],
  ]);
  assert.equal(found[2]?.sdk, true);
  assert.equal(found[0]?.path, '.github/workflows/ci.yml');
});

test('matrices, expressions, aliases, blocks and other inputs are skipped', () => {
  const found = read([
    'node-version: [18, 20]',
    'node-version: ${{ matrix.node }}',
    'node-version: lts/*',
    'node-version: latest',
    'node-version: |',
    'node-version: >-',
    'node-version: *anchor',
    'node-version: &anchor 20',
    'node-version:',
    '  - 18',
    'node-version: \'\'',
    'php-version: nightly',
    'php-version: 8.x',
    'php-version: 8',
    'dotnet-version: 8.x',
    'go-version: go1.22.3',
    'go-version: ^1.22',
    'go-version: stable',
    'python-version: 3.x',
    'python-version: 3.13t',
    'python-version: 3.14-dev',
    'java-version: 17.0.7+7',
    'java-version: 21-ea',
    'java-version: latest',
    'go-version-file: go.mod',
    'node-version-file: .nvmrc',
    'run: echo node-version: 20',
  ].join('\n'));
  assert.deepEqual(found, []);
});

test('at most 20 declarations come from one file', () => {
  const found = read(Array.from({ length: 30 }, (_, at) => `node-version: 20.${at}.0`).join('\n'));
  assert.equal(found.length, MAX_PER_FILE);
});

test('the line of a PHP and a .NET declaration is major and minor, and only PHP allows a fix comparison', () => {
  assert.deepEqual(declaration('php', 'p', '8.3'), { language: 'php', path: 'p', version: '8.3', line: '8.3', top: null });
  assert.deepEqual(declaration('php', 'p', '8.3.x'), { language: 'php', path: 'p', version: '8.3', line: '8.3', top: null });
  assert.deepEqual(declaration('php', 'p', '8.3.10')?.top, [8, 3, 10]);
  for (const text of ['8', '8.x', '8.x.x', '8.3.4xx', '8.3.1.2', 'x.3']) assert.equal(declaration('php', 'p', text), null, text);
  assert.deepEqual(declaration('dotnet', 'p', '8.0.404'), { language: 'dotnet', path: 'p', version: '8.0.404', line: '8.0', top: null });
  assert.deepEqual(declaration('dotnet', 'p', '8.0.4xx'), { language: 'dotnet', path: 'p', version: '8.0.4xx', line: '8.0', top: null });
  assert.deepEqual(declaration('dotnet', 'p', '8.0.4xx', 'sdk'), { language: 'dotnet', path: 'p', version: '8.0.4xx', line: '8.0', top: [8, 0, 499], sdk: true });
  assert.deepEqual(declaration('dotnet', 'p', '8.0.130', 'sdk'), { language: 'dotnet', path: 'p', version: '8.0.130', line: '8.0', top: [8, 0, 130], sdk: true });
  assert.deepEqual(declaration('dotnet', 'p', '8.0.8', 'runtime'), { language: 'dotnet', path: 'p', version: '8.0.8', line: '8.0', top: [8, 0, 8] });
  assert.deepEqual(declaration('dotnet', 'p', '8.0.x', 'sdk'), { language: 'dotnet', path: 'p', version: '8.0', line: '8.0', top: null });
  for (const [text, kind] of [['8.0.8', 'sdk'], ['8.0.0xx', 'sdk'], ['8.0.4xx', 'runtime'], ['8.0.zz', 'sdk']] as const) assert.equal(declaration('dotnet', 'p', text, kind), null, text);
  assert.deepEqual(declaration('java', 'p', '8u514'), { language: 'java', path: 'p', version: '8u514', line: '8', top: [8, 0, 514] });
  assert.deepEqual(declaration('java', 'p', '21.0.13.0.3'), { language: 'java', path: 'p', version: '21.0.13.0.3', line: '21', top: [21, 0, 13, 0, 3] });
  for (const text of ['21.0.13.0.3.1', '21.0.x.1', '8u']) assert.equal(declaration('java', 'p', text), null, text);
  assert.deepEqual(declaration('dotnet', 'p', '8.0'), { language: 'dotnet', path: 'p', version: '8.0', line: '8.0', top: null });
  assert.equal(declaration('dotnet', 'p', '8'), null);
  assert.equal(declaration('dotnet', 'p', '8.0.4yy'), null);
  assert.equal(declaration('node', 'p', '24.1.4xx'), null);
});

test('Java, Go and Python set-up versions are read', () => {
  const found = read(['java-version: 21', 'go-version: "1.22.3"', 'python-version: 3.12.1', 'python-version: 3.12'].join('\n'));
  assert.deepEqual(found.map(({ language, version, top }) => [language, version, top]), [
    ['java', '21', null],
    ['go', '1.22.3', [1, 22, 3]],
    ['python', '3.12.1', [3, 12, 1]],
    ['python', '3.12', null],
  ]);
});
