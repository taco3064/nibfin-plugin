/*
 * Reads the .NET versions of a project file or `Directory.Build.props`: the values of
 * `TargetFramework` and `TargetFrameworks` that are `net<major>.<minor>`, also with an operating
 * system suffix (`net8.0-windows`). `netcoreapp`, `netstandard`, .NET Framework monikers and
 * expressions are skipped.
 */
import { lineOf, type Declaration } from '../languages/declarations.ts';
import { MAX_PER_FILE } from '../languages/workflows.ts';

const ELEMENT = /<TargetFrameworks?(?:\s[^>]*)?>([^<]*)<\/TargetFrameworks?>/g;
const MONIKER = /^net(\d{1,6})\.(\d{1,6})(?:-[A-Za-z0-9.]+)?$/;

export function dotnetDeclarations(path: string, text: string): Declaration[] {
  const found: Declaration[] = [];
  for (const element of text.replace(/<!--[\s\S]*?-->/g, ' ').matchAll(ELEMENT)) {
    for (const value of (element[1] as string).split(';')) {
      const moniker = MONIKER.exec(value.trim());
      if (!moniker) continue;
      const line = lineOf('dotnet', [Number(moniker[1]), Number(moniker[2])]);
      if (!found.some((known) => known.line === line)) found.push({ language: 'dotnet', path, version: line, line, top: null });
    }
  }
  return found.slice(0, MAX_PER_FILE);
}
