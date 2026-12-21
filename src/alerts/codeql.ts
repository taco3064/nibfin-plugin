/*
 * What a `code_scanning_alert` delivery means for the request of new CodeQL alerts: an alert on
 * the default branch to file, a dismissed one, or nothing.
 */
import type { AlertDelivery } from './types.ts';

/** The actions that can file an alert. */
const RAISES = ['created', 'appeared_in_branch', 'reopened', 'reopened_by_user'];
/** The longest text of one value, so that a request holds many alerts. */
const MAX_TEXT = 500;

/** The fields of `value` when it is an object, else none. */
const fields = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null ? value as Record<string, unknown> : {});

/** `value` as one line of text, or null when it says nothing. */
function oneLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Control characters and line separators would start a line of the request.
  const line = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim().slice(0, MAX_TEXT).trim();
  return line || null;
}

const commitOf = (value: unknown): string | null =>
  (typeof value === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value.toLowerCase() : null);

const linkOf = (value: unknown): string | null =>
  (typeof value === 'string' && value.length <= MAX_TEXT && /^https:\/\/github\.com\/[^\s<>`]*$/.test(value) ? value : null);

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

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
  const rule = fields(found.rule);
  const location = fields(instance.location);
  return {
    kind: 'raise',
    reopened: action === 'reopened_by_user',
    alert: {
      number,
      url: linkOf(found.html_url),
      rule: oneLine(rule.id),
      severity: oneLine(rule.security_severity_level) ?? oneLine(rule.severity),
      path: oneLine(location.path),
      line: positive(location.start_line) ? location.start_line : null,
      commit: commitOf(oid) ?? commitOf(instance.commit_sha),
    },
  };
}
