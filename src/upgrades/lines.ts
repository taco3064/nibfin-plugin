/*
 * The version line of one value an upgrade check reads. A value naming only a line counts (`21`,
 * `3.12`). The readings of this function only: a Java `1.N` is line `N` (`1.8` is Java 8), and a
 * .NET `N.x` is line `N.0`. Anything else goes through the security reader, so a range, an alias
 * or an expression gives nothing.
 */
import { declaration, type Declaration } from '../languages/declarations.ts';
import type { Language } from '../releases/source.ts';

/** The declaration of one plain value of a language, or null when it is not one. */
export function upgradeLine(language: Language, path: string, raw: string, dotnet?: 'sdk' | 'runtime'): Declaration | null {
  const value = raw.trim().replace(/^v/, '');
  if (value.includes('$')) return null;
  const legacy = language === 'java' ? /^1\.(\d{1,6})$/.exec(value) : null;
  if (legacy) return declaration(language, path, legacy[1] as string);
  const wildcard = language === 'dotnet' ? /^(\d{1,6})\.[xX]$/.exec(value) : null;
  if (wildcard) {
    const line = `${wildcard[1]}.0`;
    return { language, path, version: value, line, top: null };
  }
  return declaration(language, path, value, dotnet);
}

/** The first line with content of a version file, without comments, as a declaration. */
export function versionFileLine(language: Language, path: string, text: string): Declaration | null {
  const first = text.split(/\r?\n/).map((line) => (line.split('#')[0] as string).trim()).find((line) => line !== '');
  return first === undefined ? null : upgradeLine(language, path, first);
}
