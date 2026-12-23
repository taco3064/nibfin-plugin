/*
 * Reads the language versions the set-up inputs of a workflow file give, for an upgrade check:
 * the same inputs, plain values and line-by-line reading as the security check, with this
 * function's readings of a value. A `java-version` in a step that uses `actions/setup-java` takes
 * its vendor from that step's `distribution`, through a fixed table of the action's keywords.
 */
import type { Declaration } from '../languages/declarations.ts';
import { MAX_PER_FILE, scalar, WORKFLOW_INPUTS } from '../languages/workflows.ts';
import type { Language } from '../releases/source.ts';
import { upgradeLine } from './lines.ts';

/** The `distribution` keywords of `actions/setup-java` and the vendor each one is; `jdkfile` and unknown values show none. */
const DISTRIBUTIONS: Record<string, string> = {
  'temurin': 'Eclipse Temurin',
  'corretto': 'Amazon Corretto',
  'zulu': 'Azul Zulu',
  'semeru': 'IBM Semeru',
  'microsoft': 'Microsoft Build of OpenJDK',
  'oracle': 'Oracle',
  'oracle-openjdk': 'Oracle',
  'graalvm': 'Oracle',
  'graalvm-community': 'GraalVM Community',
  'liberica': 'BellSoft Liberica',
  'liberica-nik': 'BellSoft Liberica',
  'sapmachine': 'SapMachine',
  'dragonwell': 'Alibaba Dragonwell',
  'redhat': 'Red Hat build of OpenJDK',
  'jetbrains': 'JetBrains Runtime',
  'kona': 'Tencent Kona',
};

const INPUT = new RegExp(`^(\\s*)(-\\s+)?(${Object.keys(WORKFLOW_INPUTS).join('|')})\\s*:\\s*(.*)$`);
const ITEM = /^(\s*)-\s/;
const SETUP_JAVA = /^\s*(?:-\s+)?uses\s*:\s*['"]?actions\/setup-java@/;
const DISTRIBUTION = /^\s*(?:-\s+)?distribution\s*:\s*(.*)$/;

const itemIndent = (line: string): number => ITEM.exec(line)?.[1]?.length ?? Infinity;

/** The vendor of the setup-java step around line `at` (whose key is indented by `indent`), or null when the step is another one or shows none. */
function vendorAt(lines: string[], at: number, indent: number): string | null {
  let start = at;
  while (start >= 0 && itemIndent(lines[start] as string) >= indent) start -= 1;
  if (start < 0) return null;
  const stepIndent = itemIndent(lines[start] as string);
  let end = at + 1;
  while (end < lines.length && itemIndent(lines[end] as string) > stepIndent) end += 1;
  const step = lines.slice(start, end);
  if (!step.some((line) => SETUP_JAVA.test(line))) return null;
  const value = scalar(step.map((line) => DISTRIBUTION.exec(line)).find((found) => found)?.[1] ?? '');
  return value !== null && Object.hasOwn(DISTRIBUTIONS, value) ? DISTRIBUTIONS[value] as string : null;
}

export function upgradeWorkflowDeclarations(path: string, text: string): Declaration[] {
  const lines = text.split(/\r?\n/);
  const found: Declaration[] = [];
  lines.forEach((line, at) => {
    const input = INPUT.exec(line);
    const value = input ? scalar(input[4] as string) : null;
    if (found.length >= MAX_PER_FILE || !input || value === null) return;
    const language = WORKFLOW_INPUTS[input[3] as string] as Language;
    const declared = upgradeLine(language, path, value, input[3] === 'dotnet-version' ? 'sdk' : undefined);
    if (!declared) return;
    const indent = (input[1] as string).length + (input[2] ? (input[2] as string).length : 0);
    found.push(language === 'java' ? { ...declared, vendor: vendorAt(lines, at, indent) } : declared);
  });
  return found;
}
