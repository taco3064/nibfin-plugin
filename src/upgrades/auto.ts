/*
 * The conditions under which an automatic Language version upgrade is filed without `pending`
 * (Proposal R13.33). Pure: a finding and the test gate give the list of conditions that do not
 * hold; an empty list means the request may start planning at once.
 */
import { compareParts } from '../languages/versions.ts';
import type { Gate, GateMissing } from '../settings/updates.ts';
import { isProtectedPath, type UpgradeFinding } from './decide.ts';

/** A condition that does not hold, with what the request's body has to say about it. */
export type Wait =
  | { kind: 'gate'; missing: GateMissing[] }
  | { kind: 'protected'; paths: string[] }
  | { kind: 'lines'; lines: string[] }
  | { kind: 'oracle' }
  | { kind: 'vendor' };

const numbers = (line: string): number[] => line.split('.').map(Number);

/** The conditions that keep this finding waiting for a person; empty when every one holds. */
export function autoWaits(finding: UpgradeFinding, gate: Gate): Wait[] {
  const waits: Wait[] = [];
  if ('missing' in gate) waits.push({ kind: 'gate', missing: gate.missing });
  // Only a declaration older than the target needs a change; one at the target line already has it.
  const paths = [...new Set(finding.declarations
    .filter(({ line, path }) => compareParts(numbers(line), numbers(finding.target)) < 0 && isProtectedPath(path))
    .map(({ path }) => path))];
  if (paths.length) waits.push({ kind: 'protected', paths });
  if (finding.lines.length > 1) waits.push({ kind: 'lines', lines: finding.lines.map(({ line }) => line) });
  if (finding.language === 'java') {
    const vendors = finding.declarations.map(({ vendor }) => vendor).filter((vendor) => vendor !== null && vendor !== undefined);
    if (vendors.includes('Oracle')) waits.push({ kind: 'oracle' });
    else if (!vendors.length) waits.push({ kind: 'vendor' });
  }
  return waits;
}
