/*
 * The title and body of a Language version upgrade request. The request waits for a decision, so
 * its body, not a comment, says so. File paths and versions go in code spans, so that they only
 * ever render as text; vendor names come from fixed tables. The text never says whether a payment
 * is due for a Java runtime.
 */
import { code } from '../alerts/text.ts';
import { MAX_BODY } from '../filing/types.ts';
import type { Declaration } from '../languages/declarations.ts';
import { NAMES, REMINDER } from '../languages/text.ts';
import { LANGUAGE_GOAL } from '../ui/upgrade-rules.ts';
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

/** The body: blocks of lines, each block one paragraph or list, joined by blank lines. */
function render(finding: UpgradeFinding, listed: number): string {
  const { language, target, targetEnd, lines, declarations, protectedPaths } = finding;
  const name = NAMES[language];
  const files = declarations.filter(({ path }) => !protectedPaths.includes(path));
  const shown = files.slice(0, listed);
  const protectedFiles = declarations.filter(({ path }) => protectedPaths.includes(path));
  const kind = LTS.has(language) ? 'newest long-term support line' : 'newest stable line';
  const blocks: string[][] = [
    [`This repository declares an older ${name} line than the upgrade target, the ${kind}: ${name} ${code(target)}.`],
    ['This request waits for a decision. Remove the `pending` label to start the upgrade; close this Issue to decline it.'],
    ['Nibfin may add a comment that it found no explanation for `pending`. That comment can be ignored.'],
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
    ['The language goal of the upgrade rules:', `> ${LANGUAGE_GOAL}`],
    ['Add this goal to the project\'s Proposal before removing `pending`.'],
    [REMINDER],
  ];
  return blocks.map((block) => block.join('\n')).join('\n\n');
}

/** The title and body of the request for one finding; a long list of files is cut to fit the limit. */
export function upgradeText(finding: UpgradeFinding): { title: string; body: string } {
  const limit = MAX_BODY - MARKER_ROOM;
  let listed = finding.declarations.length;
  while (render(finding, listed).length > limit && listed > 0) listed = Math.floor(listed / 2);
  return { title: `Language version upgrade: ${NAMES[finding.language]} ${finding.target}`, body: render(finding, listed) };
}
