import type { Failure } from '../github/app.ts';

type Reason =
  | 'app-config-missing'
  | 'sign-in-failed'
  | 'settings-github-failed'
  | 'settings-store-failed'
  | 'mapping-saved'
  | 'filing-setting-saved'
  | 'filing-setting-refused'
  | 'filing-setting-deleted'
  | 'proposal-setting-saved'
  | 'proposal-setting-refused'
  | 'proposal-setting-deleted'
  | 'alerts-setting-saved'
  | 'alerts-setting-refused'
  | 'alerts-setting-deleted'
  | 'updates-setting-saved'
  | 'updates-setting-refused'
  | 'updates-setting-deleted'
  | 'updates-gate-missing'
  | 'updates-gate-unread'
  | 'upgrade-auto-saved'
  | 'upgrade-auto-refused'
  | 'upgrade-auto-gate-missing'
  | 'upgrade-auto-gate-unread'
  | 'mapping-refused'
  | 'mapping-undone'
  | 'mapping-deleted'
  | 'old-link-left'
  | 'sentry-connection-saved'
  | 'sentry-connection-refused'
  | 'sentry-connection-undone'
  | 'sentry-connection-deleted'
  | 'sentry-connected'
  | 'sentry-connect-failed'
  | 'sentry-project-failed'
  | 'sentry-authorization-removed'
  | 'sentry-uninstalled'
  | 'sentry-uninstall-failed'
  | 'notion-connected'
  | 'notion-connect-failed'
  | 'notion-mapping-saved'
  | 'notion-mapping-refused'
  | 'notion-mapping-deleted'
  | 'notion-connection-revoked'
  | 'notion-revoke-at-notion-failed'
  | 'notion-authorization-revoked'
  | 'installation-owner-recorded'
  | 'installation-owner-record-failed'
  | 'alert-scan-unqueued'
  | 'language-check-unqueued'
  | 'upgrade-check-unqueued'
  | 'language-check-skipped'
  | 'installation-data-deleted'
  | 'installation-data-delete-failed'
  | 'installation-data-delete-partial';

type Details = {
  step?: Failure['step'];
  status?: number | null;
  delivery?: string | null;
  installation?: number;
  repositories?: number[] | 'all';
  kept?: number;
  skipped?: number;
};

/**
 * Writes one JSON log line of the settings routes. Callers pass only fixed strings, ids, counts and
 * statuses: never tokens, secrets, cookies, bodies or error messages.
 */
export function log(reason: Reason, details: Details = {}): void {
  console.log(JSON.stringify({ reason, ...details }));
}
