/*
 * Reads the language versions a repository's workflow files set up. Only a scalar value of a known
 * set-up input (`node-version`, `php-version`, `dotnet-version`, `java-version`, `go-version`, `python-version`) is read, line by line with strict
 * patterns, since no YAML parser is installed and only a plain value can be decided at all. A
 * matrix, a list, a block, an expression (`${{ ... }}`), an alias (`lts/*`, `latest`) or a value
 * that is not a version is skipped. The files are only read through the GitHub API, never written.
 */
import type { Language } from '../releases/source.ts';
import { declaration, type Declaration } from './declarations.ts';

/** The set-up inputs that are read, and the language each one is for. */
export const WORKFLOW_INPUTS: Record<string, Language> = {
  'node-version': 'node',
  'php-version': 'php',
  'dotnet-version': 'dotnet',
  'java-version': 'java',
  'go-version': 'go',
  'python-version': 'python',
};

/** The most declarations one workflow file gives. */
export const MAX_PER_FILE = 20;

const INPUT = new RegExp(`^\\s*(?:-\\s+)?(${Object.keys(WORKFLOW_INPUTS).join('|')})\\s*:\\s*(.*)$`);
/** A value that starts like a list, a block scalar, an expression, an alias or an anchor. */
const UNDECIDABLE = /^(\[|\||>|\$\{\{|\*|&)/;

/** The scalar of a value: without a trailing comment and one pair of matching quotes; null when it is empty or undecidable. */
export function scalar(raw: string): string | null {
  const value = raw.replace(/\s+#.*$/, '').trim();
  if (value === '' || UNDECIDABLE.test(value)) return null;
  const quoted = /^(['"])(.*)\1$/.exec(value);
  return quoted ? (quoted[2] as string).trim() : value;
}

/** The declarations the set-up inputs of one workflow file give. */
export function workflowDeclarations(path: string, text: string): Declaration[] {
  const found: Declaration[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (found.length >= MAX_PER_FILE) break;
    const input = INPUT.exec(line);
    const value = input ? scalar(input[2] as string) : null;
    if (!input || value === null) continue;
    // `dotnet-version` names an SDK version.
    const declared = declaration(WORKFLOW_INPUTS[input[1] as string] as Language, path, value, input[1] === 'dotnet-version' ? 'sdk' : undefined);
    if (declared) found.push(declared);
  }
  return found;
}
