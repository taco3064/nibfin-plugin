/*
 * Reads the language versions in the `FROM` lines of a Dockerfile or Containerfile. Only the
 * official images of the six languages are read (see `IMAGES`), with a tag that starts with a
 * numeric version. A digest, a variable, a missing tag, an alias tag (`lts`, `latest`, a
 * codename), a pre-release tag, another image or registry, and a `FROM` line that continues on the
 * next line cannot be decided and are skipped. The file is only read, line by line.
 */
import type { Language } from '../releases/source.ts';
import { declaration, type Declaration } from './declarations.ts';
import { MAX_PER_FILE } from './workflows.ts';

const DOCKER_HUB: Record<string, Language> = { 'node': 'node', 'python': 'python', 'golang': 'go', 'php': 'php', 'eclipse-temurin': 'java' };
/** The .NET images, and whether the tag of each names an SDK version or a runtime version. */
const DOTNET: Record<string, 'sdk' | 'runtime'> = {
  'mcr.microsoft.com/dotnet/sdk': 'sdk',
  'mcr.microsoft.com/dotnet/aspnet': 'runtime',
  'mcr.microsoft.com/dotnet/runtime': 'runtime',
};

/** The image names that are read, and the language of each; Docker Hub images also with their default namespace spelled out. */
export const IMAGES: Record<string, Language> = {
  ...Object.fromEntries(Object.keys(DOTNET).map((name) => [name, 'dotnet' as const])),
  ...Object.fromEntries(
    Object.entries(DOCKER_HUB).flatMap(([name, language]) => ['', 'library/', 'docker.io/', 'docker.io/library/'].map((prefix) => [`${prefix}${name}`, language])),
  ),
};

const FROM = /^\s*FROM\s+(.*)$/i;
const TAG = /^(\d{1,6}(?:\.\d{1,6}){0,2})(?:_\d{1,6})?(?:-([0-9A-Za-z.-]+))?$/;
/** The tag of a Java image: an update such as `8u514`, or up to five numbers, then a build number. */
export const JAVA_TAG = /^(\d{1,6}u\d{1,6}|\d{1,6}(?:\.\d{1,6}){0,4})(?:_\d{1,6})?(?:-([0-9A-Za-z.-]+))?$/;
export const PRE_RELEASE = /^(rc|alpha|beta|ea|preview|tip)/;

/** The declaration of one image reference, or null. */
export function imageDeclaration(path: string, reference: string): Declaration | null {
  if (reference.includes('$') || reference.includes('@')) return null;
  const colon = reference.lastIndexOf(':');
  if (colon < reference.lastIndexOf('/')) return null;
  const key = reference.slice(0, colon);
  const language = Object.hasOwn(IMAGES, key) ? IMAGES[key] : undefined;
  const tag = (language === 'java' ? JAVA_TAG : TAG).exec(reference.slice(colon + 1));
  if (!language || !tag) return null;
  if (PRE_RELEASE.test(tag[2] ?? '')) return null;
  return declaration(language, path, tag[1] as string, DOTNET[reference.slice(0, colon)]);
}

/** The declarations the `FROM` lines of one Dockerfile or Containerfile give. */
export function imageDeclarations(path: string, text: string, read: (path: string, reference: string) => Declaration | null = imageDeclaration): Declaration[] {
  const found: Declaration[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (found.length >= MAX_PER_FILE) break;
    const from = FROM.exec(line);
    if (!from || /[\\`]\s*$/.test(line)) continue;
    const reference = (from[1] as string).trim().split(/\s+/).find((token) => !token.startsWith('--'));
    const declared = reference === undefined ? null : read(path, reference);
    if (declared) found.push(declared);
  }
  return found;
}
