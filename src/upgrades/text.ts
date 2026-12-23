/*
 * The title and body of a Language version upgrade request. A request that waits for a decision
 * says so, and why, in its body, not in a comment. File paths and versions go in code spans, so that they only
 * ever render as text; vendor names come from fixed tables. The text never says whether a payment
 * is due for a Java runtime.
 */
import { code } from '../alerts/text.ts';
import { MAX_BODY } from '../filing/types.ts';
import type { Declaration } from '../languages/declarations.ts';
import { NAMES, REMINDER } from '../languages/text.ts';
import { LANGUAGE_GOAL } from '../ui/upgrade-rules.ts';
import type { Wait } from './auto.ts';
import type { UpgradeFinding } from './decide.ts';

/** Room left under the body limit for the run marker. */
const MARKER_ROOM = 200;
const LTS = new Set(['node', 'dotnet', 'java']);

const dated = (end: string | null): string => (end ? `, support ends ${end}` : '');

/** One declaring file with its version, and for Java its vendor. */
function declared({ path, version, vendor, language, minimum }: Declaration): string {
  const shown = language === 'java' ? ` (${vendor ?? 'vendor not shown'})` : '';
  return `- ${code(path)}: ${code(version)}${shown}${minimum ? ' (the `go` line)' : ''}`;
}

function javaNote(found: Declaration[]): string[] {
  const vendors = [...new Set(found.map(({ vendor }) => vendor).filter((vendor) => vendor !== null && vendor !== undefined))] as string[];
  const unclear = found.some(({ vendor }) => vendor === null || vendor === undefined || vendor === 'Oracle');
  return [
    `The declarations show this Java vendor: ${vendors.length ? vendors.join(', ') : 'none'}.`,
    ...(unclear
      ? ['Check the license of the new Java version for the vendor before the upgrade. Free OpenJDK builds, such as Eclipse Temurin, are available.']
      : []),
  ];
}

/** What each failed condition of an automatic upgrade says, and what to do about it. */
function waitText(wait: Wait, name: string): string {
  switch (wait.kind) {
    case 'gate':
      return '- This repository has no automated-test gate now: add a verification line with a test stage, or save a workflow under Run filing in the Plus settings. Then remove `pending`, or close this Issue.';
    case 'protected':
      return `- These files in \`.github/workflows/\` or \`.nibfin/\` declare an older version: ${wait.paths.map(code).join(', ')}. Make the new version available there first, then remove \`pending\`.`;
    case 'lines':
      return `- The repository declares several ${name} lines (${wait.lines.map(code).join(', ')}), which may be on purpose. Decide whether to upgrade, then remove \`pending\` or close this Issue.`;
    case 'oracle':
      return '- A declaration names Oracle as the Java vendor. Check the license of the new version, or choose a free OpenJDK build such as Eclipse Temurin, then remove `pending`.';
    case 'vendor':
      return '- No declaration shows the Java vendor. Check which vendor the project uses and its license for the new version, then remove `pending`.';
  }
}

/**
 * The body: blocks of lines, each block one paragraph or list, joined by blank lines. `waits` is
 * null in notify mode, a list of failed conditions when automatic upgrades are chosen but the
 * request has to wait, and an empty list when automatic upgrades are chosen and the request starts
 * planning at once.
 */
function render(finding: UpgradeFinding, listed: number, waits: Wait[] | null): string {
  const { language, target, targetEnd, lines, declarations, protectedPaths } = finding;
  const name = NAMES[language];
  const files = declarations.filter(({ path }) => !protectedPaths.includes(path));
  const shown = files.slice(0, listed);
  const protectedFiles = declarations.filter(({ path }) => protectedPaths.includes(path));
  const kind = LTS.has(language) ? 'newest long-term support line' : 'newest stable line';
  const blocks: string[][] = [
    [`This repository declares an older ${name} line than the upgrade target, the ${kind}: ${name} ${code(target)}.`],
    ...(waits?.length === 0
      ? [['Automatic upgrades are chosen for this repository and every condition holds, so this request has no `pending` label and its planning starts now. Close this Issue to decline it.']]
      : [
          ['This request waits for a decision. Remove the `pending` label to start the upgrade; close this Issue to decline it.'],
          ['Nibfin may add a comment that it found no explanation for `pending`. That comment can be ignored.'],
          ...(waits ? [['### Why it waits', 'Automatic upgrades are chosen for this repository, but this request waits for a person:', ...waits.map((wait) => waitText(wait, name))]] : []),
        ]),
    [`An older \`Language version upgrade\` request for ${name} that is still open can be closed.`],
    ['A line that has ended may also be named in a `Language security updates: owner action` request.'],
    [`### ${name} lines`, ...lines.map(({ line, end }) => `- ${code(line)}${dated(end)}`), `- Target ${code(target)}${dated(targetEnd)}`],
    ['### Declared in', ...shown.map(declared), ...(files.length > shown.length ? [`- and ${files.length - shown.length} more files`] : [])],
    ...(protectedFiles.length
      ? [['### Files in protected paths', 'A person has to make the new version available for these files first, and remove the old one after the upgrade.'], protectedFiles.map(declared)]
      : []),
    ...(declarations.some(({ minimum }) => minimum)
      ? [['A `go.mod` read through its `go` line also states the lowest Go version the module\'s users need.']]
      : []),
    ...(language === 'java' ? [javaNote(declarations)] : []),
    waits?.length === 0
      ? ['The language goal of the upgrade rules, which the admin who chose automatic upgrades confirmed is in the project\'s Proposal:', `> ${LANGUAGE_GOAL}`]
      : ['The language goal of the upgrade rules:', `> ${LANGUAGE_GOAL}`],
    ...(waits?.length === 0 ? [] : [['Add this goal to the project\'s Proposal before removing `pending`.']]),
    [REMINDER],
  ];
  return blocks.map((block) => block.join('\n')).join('\n\n');
}

/** The title and body of the request for one finding; a long list of files is cut to fit the limit. */
export function upgradeText(finding: UpgradeFinding, waits: Wait[] | null): { title: string; body: string } {
  const limit = MAX_BODY - MARKER_ROOM;
  let listed = finding.declarations.length;
  while (render(finding, listed, waits).length > limit && listed > 0) listed = Math.floor(listed / 2);
  return { title: `Language version upgrade: ${NAMES[finding.language]} ${finding.target}`, body: render(finding, listed, waits) };
}
