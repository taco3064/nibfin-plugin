/*
 * What a `code_scanning_alert` delivery means for the request of new CodeQL alerts: an alert on
 * the default branch to file, a dismissed one, or nothing.
 */
import { fields, linkOf, oneLine, positive } from './payload.ts';
import type { AlertDelivery, CodeqlAlert } from './types.ts';

/** The actions that can file an alert. */
const RAISES = ['created', 'appeared_in_branch', 'reopened', 'reopened_by_user'];
export const commitOf = (value: unknown): string | null =>
  (typeof value === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value.toLowerCase() : null);

/** The alert as the request lists it, from an alert of a payload or of GitHub's list; `number` is checked. */
export function codeqlAlert(found: Record<string, unknown>, number: number, commit: string | null): CodeqlAlert {
  const instance = fields(found.most_recent_instance);
  const rule = fields(found.rule);
  const location = fields(instance.location);
  return {
    number,
    url: linkOf(found.html_url),
    rule: oneLine(rule.id),
    severity: oneLine(rule.security_severity_level) ?? oneLine(rule.severity),
    path: oneLine(location.path),
    line: positive(location.start_line) ? location.start_line : null,
    commit,
  };
}

/**
 * Reads a delivery of a signed payload. A user's reopening or dismissal names no `ref` and no
 * commit, so those come from the alert's most recent instance.
 */
export function codeqlDelivery(payload: unknown): AlertDelivery {
  const { action, ref, commit_oid: oid, alert, repository } = fields(payload);
  const found = fields(alert);
  const { number } = found;
  const ignore = { kind: 'ignore' } as const;
  if (fields(found.tool).name !== 'CodeQL' || !positive(number)) return ignore;
  // A dismissal covers the alert on every branch.
  if (action === 'closed_by_user') return { kind: 'dismiss', number };
  if (typeof action !== 'string' || !RAISES.includes(action)) return ignore;
  const instance = fields(found.most_recent_instance);
  const branch = fields(repository).default_branch;
  const on = typeof ref === 'string' && ref !== '' ? ref : instance.ref;
  if (typeof branch !== 'string' || on !== `refs/heads/${branch}`) return ignore;
  if (found.state === 'dismissed' || found.state === 'fixed' || found.dismissed_at) return ignore;
  return {
    kind: 'raise',
    reopened: action === 'reopened_by_user',
    alert: codeqlAlert(found, number, commitOf(oid) ?? commitOf(instance.commit_sha)),
  };
}
