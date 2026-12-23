/*
 * Reads the Go versions a `go.mod` file declares: its `go` line and its `toolchain` line. Both
 * count as exact versions (`go 1.22` is placed as `1.22.0`, `toolchain go1.22.4-custom` as
 * `1.22.4`). Pre-releases (`1.23rc1`), `toolchain default` and any other form cannot be decided
 * and are skipped. The file is only read, line by line with strict patterns.
 */
import { declaration, lineOf, type Declaration } from './declarations.ts';

const VERSION = /^(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?$/;

/** The declaration of a Go version `1.N` or `1.N.P`, or null. */
function goVersion(path: string, value: string): Declaration | null {
  const found = VERSION.exec(value);
  if (!found) return null;
  if (found[3] !== undefined) return declaration('go', path, value);
  const [major, minor] = [Number(found[1]), Number(found[2])];
  return { language: 'go', path, version: value, line: lineOf('go', [major, minor]), top: [major, minor, 0] };
}

/** The value of the first line (not indented, so not inside a block) that starts with `key`, without comment and one pair of double quotes. */
function directive(lines: string[], key: string): string | null {
  for (const line of lines) {
    const found = new RegExp(`^${key}\\s+(\\S+)$`).exec(line);
    if (found) return (found[1] as string).replace(/^"(.*)"$/, '$1');
  }
  return null;
}

/** The declarations of the `go` line and of the `toolchain` line of one `go.mod` file, each null when missing or unusable. */
export function goModLines(path: string, text: string): { go: Declaration | null; toolchain: Declaration | null } {
  const lines = text.split(/\r?\n/).map((line) => (line.split('//')[0] as string).trimEnd());
  const go = directive(lines, 'go');
  const toolchain = directive(lines, 'toolchain');
  const name = toolchain !== null && toolchain.startsWith('go') ? (toolchain.slice(2).split('-')[0] as string) : null;
  return { go: go === null ? null : goVersion(path, go), toolchain: name === null ? null : goVersion(path, name) };
}

/** The declarations the `go` and `toolchain` lines of one `go.mod` file give. */
export function goModDeclarations(path: string, text: string): Declaration[] {
  const { go, toolchain } = goModLines(path, text);
  return [go, toolchain].filter((found) => found !== null);
}
