/*
 * The title and text of the Language security updates: owner action request, and of the comment on
 * an open one. It holds what only the Owner can change: versions set in the workflow files, which
 * agents may not edit, and version lines whose support has ended, which need a decision about the
 * line to move to. File paths go in code spans, so that they only ever render as text.
 */
import { code } from '../alerts/text.ts';
import { MAX_BODY } from '../filing/types.ts';
import type { Unfixed } from './advisories.ts';
import type { Group } from './affected.ts';
import type { Ended } from './ended.ts';
import { entry, item, NAMES, REMINDER, shorten } from './text.ts';

export const OWNER_TITLE = 'Language security updates: owner action';
/** Room left under the body limit for the run marker. */
const MARKER_ROOM = 200;
/** The most declaring files and advisories one line lists. */
const MAX_DECLARED = 10;

const INTRO = 'Plus found language versions in this repository that only the Owner can change. Plus does not change them itself.';
const AGAIN = 'New findings need the Owner:';

function endedEntry({ language, line, end, declared, release }: Ended): string {
  const { version, announcement, cves, severity } = release;
  return [
    `### ${NAMES[language]} line ${code(line)}, support ended on ${end}`,
    '',
    'Declared in:',
    ...declared.slice(0, MAX_DECLARED).map(({ path, version: declaredVersion }) => `- ${code(path)} (${code(declaredVersion)})`),
    ...(declared.length > MAX_DECLARED ? [`- and ${declared.length - MAX_DECLARED} more`] : []),
    '',
    `Newest security release since then: ${code(version)}: ${announcement ?? 'announcement link not given'}. `
    + `CVE: ${cves.length ? cves.join(', ') : 'not given'}. Severity: ${severity ?? 'not given'}.`,
  ].join('\n');
}

function unfixedEntry({ language, line, declared, fix, advisories }: Unfixed): string {
  return [
    `### ${NAMES[language]} line ${code(line)}, no fix on this line`,
    '',
    'Declared in:',
    ...declared.slice(0, MAX_DECLARED).map(({ path, version }) => `- ${code(path)} (${code(version)})`),
    ...(declared.length > MAX_DECLARED ? [`- and ${declared.length - MAX_DECLARED} more`] : []),
    '',
    `Fixed from ${code(fix)} on a later line.`,
    '',
    ...advisories.slice(0, MAX_DECLARED).map(item),
    ...(advisories.length > MAX_DECLARED ? [`- and ${advisories.length - MAX_DECLARED} more`] : []),
  ].join('\n');
}

function render(groups: Group[], ended: Ended[], unfixed: Unfixed[], intro: string): string {
  const parts = [intro];
  if (groups.length) {
    parts.push(
      '## Set in workflow files',
      'Agents may not edit the files under `.github/workflows/`, so the Owner has to change these versions.',
      ...groups.map(entry),
    );
  }
  if (ended.length) {
    parts.push(
      '## Version lines whose support has ended',
      'A security release came out after these lines\' support ended, and no fix will come for them. '
      + 'The Owner has to decide which supported line to move to, then change the declarations.',
      ...ended.map(endedEntry),
    );
  }
  if (unfixed.length) {
    parts.push(
      '## Version lines without a fix',
      'These security advisories are fixed only on another version line. '
      + 'The Owner has to decide which line to move to, then change the declarations.',
      ...unfixed.map(unfixedEntry),
    );
  }
  return [...parts, REMINDER].join('\n\n');
}

/** The body of a new owner action request and the comment on an open one, which list the same findings. */
export function ownerText(found: Group[], ended: Ended[], unfixed: Unfixed[] = []): { title: string; body: string; comment: string } {
  const groups = found.map((group) => ({ ...group }));
  const limit = MAX_BODY - MARKER_ROOM;
  while (Math.max(render(groups, ended, unfixed, INTRO).length, render(groups, ended, unfixed, AGAIN).length) > limit && shorten(groups)) { /* shorten */ }
  return { title: OWNER_TITLE, body: render(groups, ended, unfixed, INTRO), comment: render(groups, ended, unfixed, AGAIN) };
}
