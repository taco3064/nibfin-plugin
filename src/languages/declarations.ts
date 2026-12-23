/*
 * Reads the language versions a repository declares in its version files, and lists the workflow
 * files whose set-up inputs are read too (see `workflows.ts`). A file is recognized by its base
 * name, in any directory of the default branch. Only values that match a strict pattern are kept;
 * anything else (an alias such as `lts/*`, a comparison range, a bare `0`) cannot be decided and
 * is skipped. A version line is the major version for Node.js and Java, and major and minor for
 * PHP, .NET, Go and Python; a fix version is placed on a line by the same rule.
 */
import type { Language } from '../releases/source.ts';

/**
 * The base names of each language's version files. `global.json` is JSON (read by `globaljson.ts`);
 * the others hold a version on their first line with content.
 */
export const VERSION_FILES: Record<Language, readonly string[]> = {
  node: ['.nvmrc', '.node-version'],
  dotnet: ['global.json'],
  php: ['.php-version'],
  java: ['.java-version'],
  go: ['.go-version'],
  python: ['.python-version'],
};

/** The most version files one check reads. */
export const MAX_FILES = 30;
/** A version file larger than this is skipped. */
export const MAX_FILE_BYTES = 4096;
/** The most workflow files one check reads, and the largest one it reads. */
export const MAX_WORKFLOWS = 20;
export const MAX_WORKFLOW_BYTES = 65536;
const MAX_PATH = 300;
const SHA = /^[0-9a-f]{40}$/;
/** Stands for "any patch" in the highest version a declaration allows. */
const ANY = Number.MAX_SAFE_INTEGER;

/** The numbers of a version; a version with fewer numbers is padded with zeros when compared. */
export type Parts = number[];

/** The kinds of file a check reads besides the version files and workflows: manifests, and for upgrades the build files and the settings. */
export type FileKind = 'go.mod' | 'container' | 'pom' | 'gradle' | 'msbuild' | 'settings';

/** A version file found in the tree; a workflow file has no language of its own (`null`). */
export type VersionFile = { language: Language | null; path: string; sha: string; kind?: FileKind };

/** The most `go.mod`, Dockerfile and Containerfile files one check reads, and the largest one it reads. */
export const MAX_MANIFESTS = 20;
export const MAX_MANIFEST_BYTES = 65536;

/** How many numbers make up a version line of each language. */
const LINE_PARTS: Record<Language, 1 | 2> = { node: 1, java: 1, php: 2, dotnet: 2, go: 2, python: 2 };

/** The version line of a version whose first two numbers are `major` and `minor`. */
export function lineOf(language: Language, [major, minor]: readonly number[]): string {
  if (LINE_PARTS[language] === 2) return `${major}.${minor}`;
  return major === 0 ? `0.${minor}` : String(major);
}

/** Whether `path` is a workflow file that is read: a YAML file directly in the workflows directory. */
export const isWorkflow = (path: string): boolean => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) && path.length <= MAX_PATH;

/** One declared version. `top` is the highest version it allows, null when it allows its whole line. */
export type Declaration = {
  language: Language;
  path: string;
  version: string;
  line: string;
  top: Parts | null;
  /** Set for a .NET SDK version or feature band, which is compared with the SDK versions of a release. */
  sdk?: true;
  /** Set only by the upgrade readings: a Java vendor from a fixed table (null when it cannot be seen), and a Go line read from the `go` line, which is also the lowest version the module's users need. */
  vendor?: string | null;
  minimum?: true;
};

type TreeEntry = { path?: unknown; type?: unknown; sha?: unknown; size?: unknown };

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The language whose version file `path` is, when it is one that may be read. */
function languageOf(path: string): Language | null {
  if (path.length > MAX_PATH || path.startsWith('.github/workflows/')) return null;
  if (path.split('/').includes('node_modules')) return null;
  const name = baseName(path);
  for (const [language, names] of Object.entries(VERSION_FILES)) {
    if (names.includes(name)) return language as Language;
  }
  return null;
}

/** The kind of manifest `path` is (`go.mod`, or a Dockerfile or Containerfile), when it may be read. */
export function manifestKind(path: string): 'go.mod' | 'container' | null {
  if (path.length > MAX_PATH || path.startsWith('.github/workflows/')) return null;
  if (path.split('/').includes('node_modules')) return null;
  const name = baseName(path);
  if (name === 'go.mod') return 'go.mod';
  if (/\.dockerignore$/i.test(name)) return null;
  return /^(dockerfile|containerfile)(\..+)?$/i.test(name) || /^.+\.(dockerfile|containerfile)$/i.test(name) ? 'container' : null;
}

/** The version files of a tree, then its workflow files and its manifests, each sorted by path and cut to their maximum; `capped` says whether any was left out. */
export function versionFiles(tree: unknown[]): { files: VersionFile[]; capped: boolean } {
  const found: VersionFile[] = [];
  const workflows: VersionFile[] = [];
  const manifests: VersionFile[] = [];
  for (const entry of tree as TreeEntry[]) {
    const { path, type, sha, size } = entry ?? {};
    if (type !== 'blob' || typeof path !== 'string' || typeof sha !== 'string' || !SHA.test(sha)) continue;
    if (typeof size !== 'number') continue;
    if (isWorkflow(path)) {
      if (size <= MAX_WORKFLOW_BYTES) workflows.push({ language: null, path, sha });
      continue;
    }
    const kind = manifestKind(path);
    if (kind) {
      if (size <= MAX_MANIFEST_BYTES) manifests.push({ language: kind === 'go.mod' ? 'go' : null, path, sha, kind });
      continue;
    }
    if (size > MAX_FILE_BYTES) continue;
    const language = languageOf(path);
    if (language) found.push({ language, path, sha });
  }
  // Paths in a tree are unique.
  const byPath = (a: VersionFile, b: VersionFile) => (a.path < b.path ? -1 : 1);
  found.sort(byPath);
  workflows.sort(byPath);
  manifests.sort(byPath);
  return {
    files: [...found.slice(0, MAX_FILES), ...workflows.slice(0, MAX_WORKFLOWS), ...manifests.slice(0, MAX_MANIFESTS)],
    capped: found.length > MAX_FILES || workflows.length > MAX_WORKFLOWS || manifests.length > MAX_MANIFESTS,
  };
}

const WILDCARD = /^[xX]$/;
const NUMBER = /^\d{1,6}$/;

const JAVA_UPDATE = /^(\d{1,6})u(\d{1,6})$/;

/**
 * The declaration a version file holds, or null when it cannot be decided. `dotnet` says whether a
 * .NET version names an SDK or a runtime; without it a .NET version gives its line only.
 */
export function declaration(language: Language, path: string, text: string, dotnet?: 'sdk' | 'runtime'): Declaration | null {
  const first = text.split(/\r?\n/).map((line) => (line.split('#')[0] as string).trim()).find((line) => line !== '');
  if (first === undefined) return null;
  const word = first.replace(/^v/, '');
  const update = language === 'java' ? JAVA_UPDATE.exec(word) : null;
  if (update) return { language, path, version: word, line: update[1] as string, top: [Number(update[1]), 0, Number(update[2])] };
  const parts = word.split('.');
  if (language === 'java' && parts.length > 3) {
    // Four and five numbers name one exact update (`21.0.13.1`).
    return parts.length <= 5 && parts.every((part) => NUMBER.test(part))
      ? { language, path, version: word, line: lineOf(language, [Number(parts[0]), Number(parts[1])]), top: parts.map(Number) }
      : null;
  }
  if (parts.length > 3) return null;
  const [major, minor, patch] = parts as [string, string | undefined, string | undefined];
  if (!NUMBER.test(major)) return null;
  const numeric = (value: string | undefined) => value !== undefined && NUMBER.test(value);
  if (LINE_PARTS[language] === 2) return twoPart(language, path, major, minor, patch, dotnet);
  const open = (value: string | undefined) => value === undefined || WILDCARD.test(value);
  // A wildcard allows everything after it, so only a wildcard may follow one.
  if (!(numeric(minor) || open(minor)) || !(numeric(patch) || open(patch))) return null;
  if (open(minor) && patch !== undefined && !open(patch)) return null;
  const top: Parts | null = open(minor)
    ? null
    : [Number(major), Number(minor), numeric(patch) ? Number(patch) : ANY];
  if (major === '0' && top === null) return null;
  const version = [major, ...(open(minor) ? [] : [minor as string, ...(numeric(patch) ? [patch as string] : [])])].join('.');
  const line = open(minor) ? major : lineOf(language, [Number(major), Number(minor)]);
  return { language, path, version: open(minor) ? major : version, line, top };
}

const BAND = /^(\d{1,6})xx$/;

/**
 * A declaration of a language whose line is major and minor, so it needs both numbers (`8` and
 * `8.x` are skipped). `top` is set for a plain patch version only: `8.3` and `8.3.x` allow the
 * whole line. A .NET declaration is either a runtime version, which is exact, or an SDK version,
 * whose patch is at least 100 (its hundreds are the feature band) and may also be a band
 * (`8.0.4xx`, which allows up to `8.0.499`). A .NET version of unknown kind gives its line only.
 */
function twoPart(
  language: Language,
  path: string,
  major: string,
  minor: string | undefined,
  patch: string | undefined,
  dotnet?: 'sdk' | 'runtime',
): Declaration | null {
  if (!NUMBER.test(major) || minor === undefined || !NUMBER.test(minor)) return null;
  const line = lineOf(language, [Number(major), Number(minor)]);
  if (patch === undefined || WILDCARD.test(patch)) return { language, path, version: line, line, top: null };
  const base = { language, path, version: `${line}.${patch}`, line };
  const band = language === 'dotnet' && dotnet !== 'runtime' ? BAND.exec(patch) : null;
  const numeric = NUMBER.test(patch);
  if (!numeric && !band) return null;
  if (language !== 'dotnet') return { ...base, top: [Number(major), Number(minor), Number(patch)] };
  if (dotnet === undefined) return { ...base, top: null };
  if (dotnet === 'runtime') return { ...base, top: [Number(major), Number(minor), Number(patch)] };
  const number = band ? Number(band[1]) * 100 + 99 : Number(patch);
  return number < 100 ? null : { ...base, top: [Number(major), Number(minor), number], sdk: true };
}
