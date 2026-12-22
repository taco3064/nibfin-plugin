/*
 * Reads the language versions a repository declares in its version files. A file is recognized by
 * its base name, in any directory of the default branch. Only values that match a strict pattern
 * are kept; anything else (an alias such as `lts/*`, a comparison range, a bare `0`) cannot be
 * decided and is skipped.
 */
import type { Language } from '../releases/source.ts';

/** The base names of each language's version files. */
/** .NET, PHP, Java, Go and Python version files are not read yet: only Node.js declarations are matched. */
export const VERSION_FILES: Record<Language, readonly string[]> = { node: ['.nvmrc', '.node-version'], dotnet: [], php: [], java: [], go: [], python: [] };

/** The most version files one check reads. */
export const MAX_FILES = 30;
/** A version file larger than this is skipped. */
export const MAX_FILE_BYTES = 4096;
const MAX_PATH = 300;
const SHA = /^[0-9a-f]{40}$/;
/** Stands for "any patch" in the highest version a declaration allows. */
const ANY = Number.MAX_SAFE_INTEGER;

export type Triple = [number, number, number];

/** A version file found in the tree. */
export type VersionFile = { language: Language; path: string; sha: string };

/** One declared version. `top` is the highest version it allows, null when it allows its whole line. */
export type Declaration = { language: Language; path: string; version: string; line: string; top: Triple | null };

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

/** The version files of a tree, sorted by path and cut to `MAX_FILES`; `capped` says whether any was left out. */
export function versionFiles(tree: unknown[]): { files: VersionFile[]; capped: boolean } {
  const found: VersionFile[] = [];
  for (const entry of tree as TreeEntry[]) {
    const { path, type, sha, size } = entry ?? {};
    if (type !== 'blob' || typeof path !== 'string' || typeof sha !== 'string' || !SHA.test(sha)) continue;
    if (typeof size !== 'number' || size > MAX_FILE_BYTES) continue;
    const language = languageOf(path);
    if (language) found.push({ language, path, sha });
  }
  // Paths in a tree are unique.
  found.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files: found.slice(0, MAX_FILES), capped: found.length > MAX_FILES };
}

const WILDCARD = /^[xX]$/;
const NUMBER = /^\d{1,6}$/;

/** The declaration a version file holds, or null when it cannot be decided. */
export function declaration(language: Language, path: string, text: string): Declaration | null {
  const first = text.split(/\r?\n/).map((line) => (line.split('#')[0] as string).trim()).find((line) => line !== '');
  if (first === undefined) return null;
  const parts = first.replace(/^v/, '').split('.');
  if (parts.length > 3) return null;
  const [major, minor, patch] = parts as [string, string | undefined, string | undefined];
  if (!NUMBER.test(major)) return null;
  const numeric = (value: string | undefined) => value !== undefined && NUMBER.test(value);
  const open = (value: string | undefined) => value === undefined || WILDCARD.test(value);
  // A wildcard allows everything after it, so only a wildcard may follow one.
  if (!(numeric(minor) || open(minor)) || !(numeric(patch) || open(patch))) return null;
  if (open(minor) && patch !== undefined && !open(patch)) return null;
  const top: Triple | null = open(minor)
    ? null
    : [Number(major), Number(minor), numeric(patch) ? Number(patch) : ANY];
  if (major === '0' && top === null) return null;
  const version = [major, ...(open(minor) ? [] : [minor as string, ...(numeric(patch) ? [patch as string] : [])])].join('.');
  const line = major === '0' ? `0.${minor}` : major;
  return { language, path, version: open(minor) ? major : version, line, top };
}
