/*
 * Reads the .NET SDK a `global.json` pins. Only `sdk.version` (a full SDK version) and
 * `sdk.rollForward` are read; `rollForward` decides which versions the file allows. The file may
 * hold JavaScript-style comments, which are removed before parsing. Anything that cannot be decided
 * (invalid JSON, no usable version, a `rollForward` that never lists as affected or is unknown) gives null.
 */
import { declaration, type Declaration } from './declarations.ts';

/** The text without `//` and block comments; null when a comment or a string is not closed. Comment text inside a string is kept. */
function withoutComments(text: string): string | null {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) return null;
      out += text.slice(i, end + 1);
      i = end + 1;
    } else if (char === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return null;
      out += ' ';
      i = end + 2;
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

const FULL = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/** The declaration a `global.json` holds, or null when it cannot be decided. */
export function globalJsonDeclaration(path: string, text: string): Declaration | null {
  const clean = withoutComments(text);
  if (clean === null) return null;
  let sdk: unknown;
  try {
    sdk = (JSON.parse(clean) as { sdk?: unknown } | null)?.sdk;
  } catch {
    return null;
  }
  if (typeof sdk !== 'object' || sdk === null || Array.isArray(sdk)) return null;
  const { version, rollForward } = sdk as { version?: unknown; rollForward?: unknown };
  if (typeof version !== 'string' || (rollForward !== undefined && typeof rollForward !== 'string')) return null;
  const full = FULL.exec(version);
  const exact = full ? declaration('dotnet', path, version, 'sdk') : null;
  if (!full || !exact) return null;
  switch (rollForward) {
    case undefined:
    case 'patch':
    case 'feature':
    case 'minor':
    case 'major':
    case 'disable':
      return exact;
    case 'latestPatch':
      return declaration('dotnet', path, `${full[1]}.${full[2]}.${Math.floor(Number(full[3]) / 100)}xx`, 'sdk');
    case 'latestFeature': {
      const line = `${Number(full[1])}.${Number(full[2])}`;
      return { language: 'dotnet', path, version: line, line, top: null };
    }
    default:
      return null;
  }
}
