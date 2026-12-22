/*
 * The title and text of the Language security updates request, and of the comment on an open one.
 * File paths go in code spans, so that they only ever render as text. Versions, CVE ids and links
 * come from values that were pattern-checked when they were read.
 */
import { code } from '../alerts/text.ts';
import { MAX_BODY } from '../filing/types.ts';
import type { Language } from '../releases/source.ts';
import type { Fix, Group } from './affected.ts';

export const TITLE = 'Language security updates';
/** Room left under the body limit for the run marker. */
const MARKER_ROOM = 200;

export const NAMES: Record<Language, string> = { node: 'Node.js', dotnet: '.NET', php: 'PHP', java: 'Java', go: 'Go', python: 'Python' };

export const REMINDER = 'If the production environment sets its language version outside this repository, '
  + 'for example on the hosting platform, the Owner has to update it there.';

/** The link, CVE ids and severity that end every item. */
const details = ({ announcement, cves, severity }: Fix): string =>
  `${announcement ?? 'announcement link not given'}. CVE: ${cves.length ? cves.join(', ') : 'not given'}. Severity: ${severity ?? 'not given'}.`;

/** One item of a group: a release, a Java advisory, a .NET security release with its SDK, or a Go or Python advisory. */
export function item(release: Fix): string {
  if (release.after !== undefined) return `- Advisory of ${release.version.split(':')[0]}, affects ${code(release.after)} and earlier: ${details(release)}`;
  if (release.advisory) return `- ${code(release.version)}, fixed in ${code(release.fix as string)}: ${details(release)}`;
  if (release.fix !== undefined) return `- Fixed in SDK ${code(release.fix)} (security release ${code(release.version)}): ${details(release)}`;
  return `- Fixed in ${code(release.version)}: ${details(release)}`;
}

export function entry({ language, version, line, paths, releases, upgrade, omitted, after, sdk }: Group): string {
  const lines = [
    `### ${NAMES[language]}${sdk ? ' SDK' : ''} ${code(version)}`,
    '',
    'Declared in:',
    ...paths.map((path) => `- ${code(path)}`),
    '',
    after
      ? `Upgrade to an update of the ${code(line)} line later than ${code(upgrade)}.`
      : `Upgrade to ${code(upgrade)}, the fixed version of the ${code(line)} line.`,
    '',
    ...releases.map(item),
  ];
  if (omitted) lines.push(`- and ${omitted} earlier security releases of this line, also fixed by the version above.`);
  return lines.join('\n');
}

const render = (groups: Group[], intro: string): string => [intro, ...groups.map(entry), REMINDER].join('\n\n');

const INTRO = 'Official security releases fix versions of language runtimes this repository declares.';
const AGAIN = 'New security releases affect this repository:';

/** Leaves out the oldest release of the group that lists the most; false when none can be left out. */
export function shorten(groups: Group[]): boolean {
  const most = Math.max(...groups.map((group) => group.releases.length));
  const longest = most > 1 ? groups.find((group) => group.releases.length === most) : undefined;
  if (!longest) return false;
  longest.releases = longest.releases.slice(0, -1);
  longest.omitted += 1;
  return true;
}

/** The body of a new request and the comment on an open one, which list the same groups. */
export function requestText(found: Group[]): { title: string; body: string; comment: string } {
  const groups = found.map((group) => ({ ...group }));
  const limit = MAX_BODY - MARKER_ROOM;
  while (Math.max(render(groups, INTRO).length, render(groups, AGAIN).length) > limit && shorten(groups)) { /* shorten */ }
  return { title: TITLE, body: render(groups, INTRO), comment: render(groups, AGAIN) };
}
