/*
 * The title and text of each alert function's request. Every text from a payload is put in a code
 * span, so that it only ever renders as text.
 */
import type { AlertFunction } from '../settings/store.ts';
import type { Alert, CodeqlAlert, DependabotAlert } from './types.ts';

/** `value` in a code span that no run of backticks inside it can close. */
export function code(value: string | null): string {
  if (value === null) return 'not given';
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

const codeqlEntry = ({ number, url, rule, severity, path, line, commit }: CodeqlAlert) => [
  `- Alert ${number}: ${url ?? 'link not given'}`,
  `  - Rule: ${code(rule)}`,
  `  - Severity: ${code(severity)}`,
  `  - File and line: ${code(path)}, line ${line ?? 'not given'}`,
  `  - Commit: ${commit ?? 'not given'}`,
].join('\n');

/** An advisory id linked to its page, which is built from an id whose form was checked. */
const advisory = (id: string | null, base: string) => (id === null ? 'not given' : `[${id}](${base}${id})`);

const dependabotEntry = (alert: DependabotAlert) => {
  const ghsa = advisory(alert.ghsa, 'https://github.com/advisories/');
  const cve = advisory(alert.cve, 'https://nvd.nist.gov/vuln/detail/');
  return [
    `- Alert ${alert.number}: ${alert.url ?? 'link not given'}`,
    `  - Advisory: GHSA ${ghsa}, CVE ${cve}`,
    `  - Package: ${code(alert.package)}, ecosystem ${code(alert.ecosystem)}`,
    `  - Severity: ${code(alert.severity)}`,
    `  - Vulnerable versions: ${code(alert.range)}`,
    `  - Patched version: ${alert.patched === null ? 'none given' : code(alert.patched)}`,
    `  - Manifest: ${code(alert.manifest)}`,
  ].join('\n');
};

/** The alerts each function files. */
type Entries = { codeql: CodeqlAlert; dependabot: DependabotAlert };

type Text<A extends Alert> = {
  title: string;
  intro: string;
  /** What a new request says after its list. */
  outro?: string;
  again: string;
  entry: (alert: A) => string;
};

export const ALERT_TEXTS: { [name in AlertFunction]: Text<Entries[name]> } = {
  codeql: {
    title: 'CodeQL alerts',
    intro: 'CodeQL raised these alerts on the default branch.',
    again: 'New CodeQL alerts on the default branch:',
    entry: codeqlEntry,
  },
  dependabot: {
    title: 'Dependency vulnerabilities',
    intro: 'Dependabot raised these alerts for the repository\'s dependencies.',
    outro: 'Dependabot alerts do not cover language toolchains and standard libraries, for example the Go standard library. Those need the project\'s own version updates.',
    again: 'New Dependabot alerts:',
    entry: dependabotEntry,
  },
};

/** The body of a new request and the comment on an open one, which list the same alerts. */
export function requestText(name: AlertFunction, alerts: Alert[]): { title: string; body: string; comment: string } {
  // A function's job and records hold only its own alerts.
  const { title, intro, outro, again, entry } = ALERT_TEXTS[name] as Text<Alert>;
  const list = alerts.map(entry).join('\n');
  const body = [intro, list, ...(outro ? [outro] : [])].join('\n\n');
  return { title, body, comment: `${again}\n\n${list}` };
}
