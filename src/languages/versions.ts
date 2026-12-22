/*
 * Parses and compares the version forms of the six languages. A version becomes a list of numbers
 * that are compared one by one, the shorter list padded with zeros. A Java update `8u512` reads as
 * `[8, 0, 512]`. A pre-release bound (a Go `1.27.0-0`, a Python `3.16.0a3`) keeps its release part
 * and is marked, because a plain declared version is compared with it through that release part.
 */
import type { Language } from '../releases/source.ts';

/** The numbers of a version, most significant first. */
export type Parts = number[];

/** A version that is read from release data: its numbers, and whether it names a pre-release. */
export type Bound = { parts: Parts; pre: boolean };

const NUMBER = '\\d{1,6}';
const PATTERNS: Record<Language, RegExp> = {
  go: new RegExp(`^(${NUMBER}(?:\\.${NUMBER}){0,2})(-[0-9A-Za-z.-]{1,40})?$`),
  python: new RegExp(`^(${NUMBER}(?:\\.${NUMBER}){0,2})((?:a|b|rc)\\d{1,6})?$`),
  java: new RegExp(`^(${NUMBER}(?:\\.${NUMBER}){0,4})()$`),
  node: new RegExp(`^(${NUMBER}\\.${NUMBER}\\.${NUMBER})()$`),
  php: new RegExp(`^(${NUMBER}\\.${NUMBER}\\.${NUMBER})()$`),
  dotnet: new RegExp(`^(${NUMBER}\\.${NUMBER}\\.${NUMBER})()$`),
};
const JAVA_UPDATE = new RegExp(`^(${NUMBER})u(${NUMBER})$`);

/** Compares two lists of numbers; negative when `a` is lower. */
export function compareParts(a: readonly number[], b: readonly number[]): number {
  for (let at = 0; at < Math.max(a.length, b.length); at += 1) {
    const difference = (a[at] ?? 0) - (b[at] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** The bound a version text of `language` gives, or null when it is not one of the language's forms. */
export function parseBound(language: Language, text: string): Bound | null {
  const update = language === 'java' ? JAVA_UPDATE.exec(text) : null;
  if (update) return { parts: [Number(update[1]), 0, Number(update[2])], pre: false };
  const found = PATTERNS[language].exec(text);
  if (!found) return null;
  return { parts: (found[1] as string).split('.').map(Number), pre: found[2] !== '' && found[2] !== undefined };
}
