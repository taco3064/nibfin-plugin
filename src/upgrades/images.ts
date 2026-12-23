/*
 * Reads the language versions in the `FROM` lines of a Dockerfile or Containerfile for an upgrade
 * check: the images of the security check, and the Java images below with the vendor each one
 * shows. `openjdk` on Docker Hub is a Java declaration whose vendor cannot be seen. A tag that does
 * not start with a numeric version, and a pre-release tag, is skipped.
 */
import { declaration, type Declaration } from '../languages/declarations.ts';
import { imageDeclaration, imageDeclarations, JAVA_TAG, PRE_RELEASE } from '../languages/images.ts';

const HUB_PREFIXES = ['', 'library/', 'docker.io/', 'docker.io/library/'];
/** The Java images, by name, and the vendor each shows; null when none can be seen. */
const JAVA_IMAGES: Record<string, string | null> = {
  ...Object.fromEntries(HUB_PREFIXES.flatMap((prefix) => [
    [`${prefix}eclipse-temurin`, 'Eclipse Temurin'],
    [`${prefix}amazoncorretto`, 'Amazon Corretto'],
    [`${prefix}ibm-semeru-runtimes`, 'IBM Semeru'],
    [`${prefix}openjdk`, null],
  ])),
  'azul/zulu-openjdk': 'Azul Zulu',
  'docker.io/azul/zulu-openjdk': 'Azul Zulu',
  'mcr.microsoft.com/openjdk/jdk': 'Microsoft Build of OpenJDK',
};
const ORACLE = 'container-registry.oracle.com/java/';

function reference(path: string, value: string): Declaration | null {
  if (value.includes('$') || value.includes('@')) return null;
  const colon = value.lastIndexOf(':');
  if (colon < value.lastIndexOf('/')) return null;
  const name = value.slice(0, colon);
  const oracle = name.startsWith(ORACLE) && name.length > ORACLE.length;
  if (!oracle && !Object.hasOwn(JAVA_IMAGES, name)) return imageDeclaration(path, value);
  // IBM Semeru tags start with `open-` or `open-jdk-`.
  const tag = JAVA_TAG.exec(value.slice(colon + 1).replace(/^open-(?:jdk-)?/, ''));
  if (!tag || PRE_RELEASE.test(tag[2] ?? '')) return null;
  const declared = declaration('java', path, tag[1] as string);
  return declared && { ...declared, vendor: oracle ? 'Oracle' : JAVA_IMAGES[name] as string | null };
}

export const upgradeImageDeclarations = (path: string, text: string): Declaration[] => imageDeclarations(path, text, reference);
