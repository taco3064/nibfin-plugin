/*
 * The Go version a `go.mod` declares, for an upgrade check: a usable `toolchain` line alone;
 * without one the `go` line, marked `minimum` because it is also the lowest Go version the
 * module's users need.
 */
import { goModLines } from '../languages/gomod.ts';
import type { Declaration } from '../languages/declarations.ts';

export function upgradeGoDeclarations(path: string, text: string): Declaration[] {
  const { go, toolchain } = goModLines(path, text);
  if (toolchain) return [toolchain];
  return go ? [{ ...go, minimum: true }] : [];
}
