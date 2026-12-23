import assert from 'node:assert/strict';
import { test } from 'node:test';

import { versionFiles } from '../../src/languages/declarations.ts';
import { gradleDeclarations, pomDeclarations } from '../../src/upgrades/build.ts';
import { upgradeDeclarations } from '../../src/upgrades/declarations.ts';
import { dotnetDeclarations } from '../../src/upgrades/dotnet.ts';
import { upgradeFiles } from '../../src/upgrades/files.ts';
import { upgradeGoDeclarations } from '../../src/upgrades/gomod.ts';
import { upgradeImageDeclarations } from '../../src/upgrades/images.ts';
import { upgradeLine, versionFileLine } from '../../src/upgrades/lines.ts';
import { settingsDeclarations } from '../../src/upgrades/settings.ts';
import { upgradeWorkflowDeclarations } from '../../src/upgrades/workflows.ts';

const brief = (found: { version: string; line: string; vendor?: string | null }[]) => found.map(({ version, line, vendor }) => [version, line, ...(vendor === undefined ? [] : [vendor])]);

test('a value naming only a line counts, a Java 1.N is line N and a .NET N.x is line N.0', () => {
  assert.equal(upgradeLine('java', 'p', '21')?.line, '21');
  assert.equal(upgradeLine('java', 'p', '1.8')?.line, '8');
  assert.equal(upgradeLine('java', 'p', '1.8')?.version, '8');
  assert.equal(upgradeLine('java', 'p', '${x}'), null);
  assert.equal(upgradeLine('dotnet', 'p', '8.x')?.line, '8.0');
  assert.equal(upgradeLine('dotnet', 'p', '8.0.x')?.line, '8.0');
  assert.equal(upgradeLine('node', 'p', 'v22')?.line, '22');
  assert.equal(upgradeLine('python', 'p', '3.12')?.line, '3.12');
  assert.equal(upgradeLine('python', 'p', '3'), null);
  assert.equal(upgradeLine('node', 'p', '>=18'), null);
  assert.equal(versionFileLine('node', '.nvmrc', '# c\n\nv20.1.0 # x\n')?.line, '20');
  assert.equal(versionFileLine('node', '.nvmrc', '\n# only\n'), null);
});

test('a pom gives the Java properties and the compiler plugin release, and skips references', () => {
  const pom = `<project><properties>
    <java.version>17</java.version>
    <maven.compiler.source>1.8</maven.compiler.source>
    <maven.compiler.target>${'${java.version}'}</maven.compiler.target>
    <maven.compiler.release>17</maven.compiler.release>
    <!-- <maven.compiler.release>11</maven.compiler.release> -->
  </properties><build><plugins>
    <plugin><artifactId>maven-surefire-plugin</artifactId><configuration><release>9</release></configuration></plugin>
    <plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>21</release></configuration></plugin>
    <plugin><artifactId>maven-compiler-plugin</artifactId><configuration><source>1.7</source></configuration></plugin>
  </plugins></build></project>`;
  assert.deepEqual(brief(pomDeclarations('pom.xml', pom)), [['17', '17', null], ['8', '8', null], ['21', '21', null]]);
});

test('a Gradle file gives the toolchain with its vendor and the compatibility values', () => {
  const kotlin = `
    // languageVersion = JavaLanguageVersion.of(8)
    java {
      toolchain {
        languageVersion = JavaLanguageVersion.of(17)
        vendor = JvmVendorSpec.ADOPTIUM
      }
      sourceCompatibility = JavaVersion.VERSION_1_8
      targetCompatibility = JavaVersion.VERSION_17
    }
    val url = "https://example.com" /* JavaLanguageVersion.of(7) */
    java.sourceCompatibility = '11'
    targetCompatibility = "1.8"
    sourceCompatibility = $x
  `;
  assert.deepEqual(brief(gradleDeclarations('build.gradle.kts', kotlin)), [['17', '17', 'Eclipse Temurin'], ['8', '8', null], ['17', '17', null], ['11', '11', null]]);
  assert.deepEqual(brief(gradleDeclarations('b', 'languageVersion.set(JavaLanguageVersion.of("21"))\nvendor.set(JvmVendorSpec.matching("x"))')), [['21', '21', null]]);
  assert.deepEqual(brief(gradleDeclarations('b', 'JavaLanguageVersion.of(21)\nvendor = JvmVendorSpec.ORACLE\nsourceCompatibility = 17;')), [['21', '21', 'Oracle'], ['17', '17', null]]);
  assert.deepEqual(brief(gradleDeclarations('b', 'JavaLanguageVersion.of(21)\nvendor = JvmVendorSpec.NOPE')), [['21', '21', null]]);
});

test('the target frameworks give net<major>.<minor> lines and skip other monikers', () => {
  const props = `<Project><PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
    <TargetFrameworks Condition="'$(X)'==''">net6.0;net8.0-windows;net48;netstandard2.0;netcoreapp3.1;$(Other);net7.0</TargetFrameworks>
    <!-- <TargetFramework>net5.0</TargetFramework> -->
  </PropertyGroup></Project>`;
  assert.deepEqual(dotnetDeclarations('a.csproj', props).map(({ line }) => line), ['8.0', '6.0', '7.0']);
});

test('the settings file gives tools.node, tools.python and tools.go only', () => {
  assert.deepEqual(brief(settingsDeclarations('.nibfin/settings.json', JSON.stringify({ tools: { node: '20', python: '3.11', go: '1.22', java: '17', php: 8 } }))), [['20', '20'], ['3.11', '3.11'], ['1.22', '1.22']]);
  assert.deepEqual(settingsDeclarations('s', '{'), []);
  assert.deepEqual(settingsDeclarations('s', '{"tools":[]}'), []);
  assert.deepEqual(settingsDeclarations('s', 'null'), []);
  assert.deepEqual(settingsDeclarations('s', '{"tools":{"node":1}}'), []);
});

test('a go.mod gives its toolchain alone, or else its go line marked as the minimum', () => {
  const both = upgradeGoDeclarations('go.mod', 'module x\n\ngo 1.21\n\ntoolchain go1.22.4\n');
  assert.deepEqual(both.map(({ version, minimum }) => [version, minimum]), [['1.22.4', undefined]]);
  const only = upgradeGoDeclarations('go.mod', 'go 1.21\ntoolchain default\n');
  assert.deepEqual(only.map(({ version, line, minimum }) => [version, line, minimum]), [['1.21', '1.21', true]]);
  assert.deepEqual(upgradeGoDeclarations('go.mod', 'module x\n'), []);
});

test('the Java images give their vendor, and the other images are read as for security updates', () => {
  const file = [
    'FROM eclipse-temurin:21-jdk',
    'FROM docker.io/library/amazoncorretto:21.0.13-alpine',
    'FROM azul/zulu-openjdk:21-latest',
    'FROM ibm-semeru-runtimes:open-17-jdk-jammy',
    'FROM ibm-semeru-runtimes:open-jdk-25.0.5.10-jdk-jammy',
    'FROM mcr.microsoft.com/openjdk/jdk:21-ubuntu',
    'FROM container-registry.oracle.com/java/openjdk:21',
    'FROM openjdk:17-jdk',
    'FROM amazoncorretto:8u514',
    'FROM openjdk:21-ea',
    'FROM openjdk:latest',
    'FROM openjdk',
    'FROM openjdk@sha256:abc',
    'FROM ${IMAGE}:21',
    'FROM container-registry.oracle.com/java/:21',
    'FROM node:20-alpine',
    'FROM mcr.microsoft.com/dotnet/sdk:8.0.100',
  ].join('\n');
  assert.deepEqual(upgradeImageDeclarations('Dockerfile', file).map(({ language, version, vendor }) => [language, version, vendor]), [
    ['java', '21', 'Eclipse Temurin'],
    ['java', '21.0.13', 'Amazon Corretto'],
    ['java', '21', 'Azul Zulu'],
    ['java', '17', 'IBM Semeru'],
    ['java', '25.0.5.10', 'IBM Semeru'],
    ['java', '21', 'Microsoft Build of OpenJDK'],
    ['java', '21', 'Oracle'],
    ['java', '17', null],
    ['java', '8u514', 'Amazon Corretto'],
    ['node', '20', undefined],
    ['dotnet', '8.0.100', undefined],
  ]);
});

test('a java-version takes its vendor from the distribution of the setup-java step', () => {
  const workflow = `jobs:
  build:
    steps:
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: 21
      - name: other
        uses: actions/setup-java@v4
        with:
          java-version: '17' # note
          distribution: "oracle"
      - uses: actions/setup-java@v4
        with:
          distribution: jdkfile
          java-version: 11
      - uses: actions/setup-java@v4
        with:
          distribution: nonsense
          java-version: 11
      - uses: some/other@v1
        with:
          java-version: 8
      - uses: actions/setup-java@v4
        with:
          java-version: 1.8
      - uses: actions/setup-java@v4
        with:
          distribution: \${{ matrix.d }}
          java-version: 22
      - uses: actions/setup-node@v4
        with:
          node-version: 20.x
      - uses: actions/setup-dotnet@v4
        with:
          dotnet-version: 8.x
      - run: x
        java-version: 9
      - java-version: 10
        uses: actions/setup-java@v4
        with:
          distribution: corretto
      - uses: actions/setup-java@v4
        with:
          java-version: \${{ matrix.java }}
`;
  const found = upgradeWorkflowDeclarations('.github/workflows/ci.yml', workflow);
  assert.deepEqual(found.map(({ language, version, vendor }) => [language, version, vendor]), [
    ['java', '21', 'Eclipse Temurin'],
    ['java', '17', 'Oracle'],
    ['java', '11', null],
    ['java', '11', null],
    ['java', '8', null],
    ['java', '8', null],
    ['java', '22', null],
    ['node', '20', undefined],
    ['dotnet', '8.x', undefined],
    ['java', '9', null],
    ['java', '10', 'Amazon Corretto'],
  ]);
  const many = Array.from({ length: 30 }, () => '  node-version: 20').join('\n');
  assert.equal(upgradeWorkflowDeclarations('w.yml', many).length, 20);
  assert.deepEqual(upgradeWorkflowDeclarations('w.yml', 'java-version: 21'), [{ ...upgradeLine('java', 'w.yml', '21'), vendor: null }]);
});

test('each kind of file gives its own declarations', () => {
  const read = (language: Parameters<typeof upgradeDeclarations>[0]['language'], path: string, text: string, kind?: Parameters<typeof upgradeDeclarations>[0]['kind']) =>
    upgradeDeclarations({ language, path, sha: 'x', kind }, text).map(({ line }) => line);
  assert.deepEqual(read(null, 'Dockerfile', 'FROM node:20', 'container'), ['20']);
  assert.deepEqual(read('go', 'go.mod', 'go 1.21', 'go.mod'), ['1.21']);
  assert.deepEqual(read('java', 'pom.xml', '<java.version>17</java.version>', 'pom'), ['17']);
  assert.deepEqual(read('java', 'build.gradle', 'JavaLanguageVersion.of(17)', 'gradle'), ['17']);
  assert.deepEqual(read('dotnet', 'a.csproj', '<TargetFramework>net8.0</TargetFramework>', 'msbuild'), ['8.0']);
  assert.deepEqual(read(null, '.nibfin/settings.json', '{"tools":{"node":"20"}}', 'settings'), ['20']);
  assert.deepEqual(read(null, '.github/workflows/a.yml', 'node-version: 18'), ['18']);
  assert.deepEqual(read('dotnet', 'global.json', '{"sdk":{"version":"8.0.100"}}'), ['8.0']);
  assert.deepEqual(read('dotnet', 'global.json', '{'), []);
  assert.deepEqual(read('java', '.java-version', '1.8'), ['8']);
});

test('the files an upgrade check reads add the build files and the root settings to the security files', () => {
  const sha = (at: number) => at.toString(16).padStart(40, '0');
  const entry = (path: string, at: number, size = 100) => ({ path, type: 'blob', sha: sha(at), size });
  const tree = [
    entry('pom.xml', 1),
    entry('svc/pom.xml', 2),
    entry('build.gradle', 3),
    entry('app/build.gradle.kts', 4),
    entry('src/App.csproj', 5),
    entry('Directory.Build.props', 6),
    entry('x.fsproj', 7),
    entry('y.vbproj', 8),
    entry('.nibfin/settings.json', 9),
    entry('sub/.nibfin/settings.json', 10),
    entry('node_modules/p/pom.xml', 11),
    entry('.github/workflows/pom.xml', 12),
    entry('big/pom.xml', 13, 70000),
    entry('.nvmrc', 14),
    entry('a'.repeat(301), 15),
    { path: 'x/pom.xml', type: 'tree', sha: sha(16) },
    { path: 'bad/pom.xml', type: 'blob', sha: 'zz', size: 1 },
    { path: 'nosize/pom.xml', type: 'blob', sha: sha(17) },
    null,
  ];
  const { files, capped } = upgradeFiles(tree);
  assert.equal(capped, false);
  assert.deepEqual(files.map(({ path, kind }) => [path, kind]), [
    ['.nvmrc', undefined],
    ['Directory.Build.props', 'msbuild'],
    ['app/build.gradle.kts', 'gradle'],
    ['build.gradle', 'gradle'],
    ['pom.xml', 'pom'],
    ['src/App.csproj', 'msbuild'],
    ['svc/pom.xml', 'pom'],
    ['x.fsproj', 'msbuild'],
    ['y.vbproj', 'msbuild'],
    ['.nibfin/settings.json', 'settings'],
  ]);
  assert.deepEqual(versionFiles(tree).files.map(({ path }) => path), ['.nvmrc']);
  const many = Array.from({ length: 25 }, (_, at) => entry(`m${String(at).padStart(2, '0')}/pom.xml`, at + 1));
  assert.equal(upgradeFiles(many).capped, true);
  assert.equal(upgradeFiles(many).files.length, 20);
});

test('a reference with a registry port and no tag, and an alias version, give nothing', () => {
  assert.deepEqual(upgradeImageDeclarations('Dockerfile', 'FROM host:5000/openjdk\nFROM node:lts'), []);
  assert.deepEqual(upgradeWorkflowDeclarations('w.yml', 'node-version: lts/*\nnode-version: abc'), []);
});

test('names inherited from Object.prototype are not vendors', () => {
  const images = upgradeImageDeclarations('Dockerfile', 'FROM constructor:17\nFROM toString:21\n');
  assert.deepEqual(images, []);
  const workflow = ['steps:', '  - uses: actions/setup-java@v4', '    with:', '      distribution: constructor', '      java-version: \'21\''].join('\n');
  const found = upgradeWorkflowDeclarations('.github/workflows/a.yml', workflow);
  assert.deepEqual(found.map(({ vendor }) => vendor), [null]);
  assert.doesNotThrow(() => structuredClone(found));
});
