/*
 * Reads the tool versions of `.nibfin/settings.json`: the strings `tools.node`, `tools.python`
 * and `tools.go`. Invalid JSON, or values of another type, declare nothing.
 */
import type { Declaration } from '../languages/declarations.ts';
import type { Language } from '../releases/source.ts';
import { upgradeLine } from './lines.ts';

const TOOLS: Record<string, Language> = { node: 'node', python: 'python', go: 'go' };

export function settingsDeclarations(path: string, text: string): Declaration[] {
  let tools: unknown;
  try {
    tools = (JSON.parse(text) as { tools?: unknown } | null)?.tools;
  } catch {
    return [];
  }
  if (typeof tools !== 'object' || tools === null || Array.isArray(tools)) return [];
  const found: Declaration[] = [];
  for (const [name, language] of Object.entries(TOOLS)) {
    const value = (tools as Record<string, unknown>)[name];
    const declared = typeof value === 'string' ? upgradeLine(language, path, value) : null;
    if (declared) found.push(declared);
  }
  return found;
}
