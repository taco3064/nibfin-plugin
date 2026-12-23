/*
 * What a `dependabot_alert` delivery means for the request of new Dependabot alerts: an open alert
 * to file, a dismissed one, or nothing. Alerts are of the default branch, so no branch is checked.
 */
import { fields, linkOf, oneLine, positive } from './payload.ts';
import type { AlertDelivery, DependabotAlert } from './types.ts';

/** The actions that can file an alert, and whether each ends an earlier dismissal. */
const RAISES = new Map<unknown, { reopened: boolean }>([
  ['created', { reopened: false }],
  ['reopened', { reopened: true }],
  // GitHub reopens an alert that an auto-triage rule had closed.
  ['auto_reopened', { reopened: true }],
]);
const DISMISSALS: unknown[] = ['dismissed', 'auto_dismissed'];

/** The forms of the advisory ids. Links are built only from a value that matches in full. */
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const CVE = /^CVE-\d{4}-\d{4,19}$/;

const idOf = (value: unknown, form: RegExp): string | null =>
  (typeof value === 'string' && form.test(value) ? value : null);

/** The alert as the request lists it, from an alert of a payload or of GitHub's list; `number` is checked. */
export function dependabotAlert(found: Record<string, unknown>, number: number): DependabotAlert {
  const dependency = fields(found.dependency);
  const named = fields(dependency.package);
  const advisory = fields(found.security_advisory);
  const vulnerability = fields(found.security_vulnerability);
  return {
    number,
    url: linkOf(found.html_url),
    ghsa: idOf(advisory.ghsa_id, GHSA),
    cve: idOf(advisory.cve_id, CVE),
    package: oneLine(named.name),
    ecosystem: oneLine(named.ecosystem),
    severity: oneLine(vulnerability.severity),
    range: oneLine(vulnerability.vulnerable_version_range),
    patched: oneLine(fields(vulnerability.first_patched_version).identifier),
    manifest: oneLine(dependency.manifest_path),
    commit: null,
  };
}

/**
 * Reads a delivery of a signed payload. Only the alert's `state` decides whether a raising action
 * counts: a reopened alert may still carry the time of its earlier dismissal.
 */
export function dependabotDelivery(payload: unknown): AlertDelivery {
  const { action, alert } = fields(payload);
  const found = fields(alert);
  const { number } = found;
  const ignore = { kind: 'ignore' } as const;
  if (!positive(number)) return ignore;
  if (DISMISSALS.includes(action)) return { kind: 'dismiss', number };
  const raise = RAISES.get(action);
  if (!raise || found.state !== 'open') return ignore;
  return { kind: 'raise', reopened: raise.reopened, alert: dependabotAlert(found, number) };
}
