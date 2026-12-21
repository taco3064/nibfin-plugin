/*
 * The title and text of each alert function's request. Every text from a payload is put in a code
 * span, so that it only ever renders as text.
 */
import type { AlertFunction } from '../settings/store.ts';
import type { Alert } from './types.ts';

/** `value` in a code span that no run of backticks inside it can close. */
function code(value: string | null): string {
  if (value === null) return 'not given';
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

const codeqlEntry = ({ number, url, rule, severity, path, line, commit }: Alert) => [
  `- Alert ${number}: ${url ?? 'link not given'}`,
  `  - Rule: ${code(rule)}`,
  `  - Severity: ${code(severity)}`,
  `  - File and line: ${code(path)}, line ${line ?? 'not given'}`,
  `  - Commit: ${commit ?? 'not given'}`,
].join('\n');

type Text = { title: string; intro: string; again: string; entry: (alert: Alert) => string };

export const ALERT_TEXTS: Record<AlertFunction, Text> = {
  codeql: {
    title: 'CodeQL alerts',
    intro: 'CodeQL raised these alerts on the default branch.',
    again: 'New CodeQL alerts on the default branch:',
    entry: codeqlEntry,
  },
};

/** The body of a new request and the comment on an open one, which list the same alerts. */
export function requestText(name: AlertFunction, alerts: Alert[]): { title: string; body: string; comment: string } {
  const { title, intro, again, entry } = ALERT_TEXTS[name];
  const list = alerts.map(entry).join('\n');
  return { title, body: `${intro}\n\n${list}`, comment: `${again}\n\n${list}` };
}
