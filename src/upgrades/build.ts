/*
 * Reads the Java version of a Maven `pom.xml` and of a Gradle `build.gradle` or `build.gradle.kts`.
 * Only plain values are read, by strict patterns after the comments are removed; a property
 * reference or an expression is skipped. For Gradle the vendor of the toolchain is read from a
 * fixed table; `matching(...)` and any other form cannot be seen.
 */
import type { Declaration } from '../languages/declarations.ts';
import { MAX_PER_FILE } from '../languages/workflows.ts';
import { upgradeLine } from './lines.ts';

/** The vendors a Gradle `JvmVendorSpec` constant names. */
const GRADLE_VENDORS: Record<string, string> = {
  ADOPTIUM: 'Eclipse Temurin',
  ADOPTOPENJDK: 'AdoptOpenJDK',
  AMAZON: 'Amazon Corretto',
  APPLE: 'Apple',
  AZUL: 'Azul Zulu',
  BELLSOFT: 'BellSoft Liberica',
  GRAAL_VM: 'GraalVM',
  HEWLETT_PACKARD: 'Hewlett Packard',
  IBM: 'IBM Semeru',
  JETBRAINS: 'JetBrains Runtime',
  MICROSOFT: 'Microsoft Build of OpenJDK',
  ORACLE: 'Oracle',
  SAP: 'SapMachine',
  TENCENT: 'Tencent Kona',
};

const POM_PROPERTY = /<(java\.version|maven\.compiler\.(?:release|source|target))>([^<]*)<\/\1>/g;
const PLUGIN = /<plugin>([\s\S]*?)<\/plugin>/g;
const COMPILER_PLUGIN = /<artifactId>\s*maven-compiler-plugin\s*<\/artifactId>/;
const POM_RELEASE = /<release>([^<]*)<\/release>/;
const TOOLCHAIN = /JavaLanguageVersion\.of\(\s*(['"]?)(\d{1,6})\1\s*\)/g;
const COMPATIBILITY = /\b(?:source|target)Compatibility\s*=?\s*(?:JavaVersion\.VERSION_(\d{1,6})(?:_(\d{1,6}))?|(['"]?)(\d{1,6}(?:\.\d{1,6})?)\3)\s*;?\s*$/;
const VENDOR = /\bvendor\s*(?:=|\.set\()\s*JvmVendorSpec\.([A-Z_]+)/;

const java = (path: string, value: string, vendor: string | null): Declaration | null => {
  const declared = upgradeLine('java', path, value);
  return declared ? { ...declared, vendor } : null;
};

/** Adds the declaration once for one path, version and vendor. */
function add(found: Declaration[], declared: Declaration | null): void {
  if (declared && !found.some((known) => known.version === declared.version && known.vendor === declared.vendor)) found.push(declared);
}

export function pomDeclarations(path: string, text: string): Declaration[] {
  const clean = text.replace(/<!--[\s\S]*?-->/g, ' ');
  const found: Declaration[] = [];
  for (const property of clean.matchAll(POM_PROPERTY)) add(found, java(path, property[2] as string, null));
  for (const plugin of clean.matchAll(PLUGIN)) {
    if (!COMPILER_PLUGIN.test(plugin[1] as string)) continue;
    const release = POM_RELEASE.exec(plugin[1] as string);
    if (release) add(found, java(path, release[1] as string, null));
  }
  return found.slice(0, MAX_PER_FILE);
}

export function gradleDeclarations(path: string, text: string): Declaration[] {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, ' ').split(/\r?\n/).map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
  const vendor = GRADLE_VENDORS[VENDOR.exec(clean)?.[1] as string] ?? null;
  const found: Declaration[] = [];
  for (const toolchain of clean.matchAll(TOOLCHAIN)) add(found, java(path, toolchain[2] as string, vendor));
  for (const line of clean.split('\n')) {
    const compatibility = COMPATIBILITY.exec(line);
    if (!compatibility) continue;
    // `VERSION_1_8` is Java 8; `VERSION_17` is Java 17.
    const named = compatibility[2] === undefined ? compatibility[1] : compatibility[2];
    add(found, java(path, (named ?? compatibility[4]) as string, null));
  }
  return found.slice(0, MAX_PER_FILE);
}
