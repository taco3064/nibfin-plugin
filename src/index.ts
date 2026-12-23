export { AlertJob } from './alerts/job.ts';
export { FilingJob } from './filing/job.ts';
export { LanguageJob } from './languages/job.ts';
export { LanguageMatch } from './languages/match.ts';
export { UpgradeJob } from './upgrades/job.ts';
export { UpgradeMatch } from './upgrades/match.ts';
export { LanguageReleases } from './releases/object.ts';
export { PlusInstallation } from './settings/store.ts';
export { SpecSyncJob } from './notion/job.ts';
export { NotionWorkspace } from './notion/workspace.ts';
export { SentryInstallation } from './sentry/installation.ts';
export { UpdatesJob } from './updates/job.ts';
import { removeAlerts, saveAlerts } from './routes/alerts-settings.ts';
import { removeUpdates, saveUpdates } from './routes/updates-settings.ts';
import { saveUpgradeAuto } from './routes/upgrade-settings.ts';
import { github } from './routes/github.ts';
import { health } from './routes/health.ts';
import { callback, login, logout } from './routes/login.ts';
import { notionEvents } from './routes/notion-events.ts';
import { notionCallback, notionConnect } from './routes/notion-oauth.ts';
import { sentry } from './routes/sentry.ts';
import { chooseSentryProject, revokeSentry, saveSentryChoice, sentryCallback, sentryConnect } from './routes/sentry-connect.ts';
import { sentryIntegration } from './routes/sentry-integration.ts';
import {
  removeConnection,
  removeFiling,
  removeMapping,
  removePage,
  removeProposal,
  revokeNotion,
  saveConnection,
  saveFiling,
  saveMapping,
  savePage,
  saveProposal,
  settings,
} from './routes/settings.ts';
import type { ObjectNamespace } from './settings/store.ts';

/** The Durable Object namespace of the filing jobs, as far as the handlers use it. */
export type JobNamespace = {
  idFromName(name: string): object;
  get(id: object): { fetch(request: Request): Promise<Response> };
};

/** The Worker's variables and secrets. Each one may be missing from a deployment. */
export type Env = {
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /**
   * Comma-separated logins of the Nibfin App bots whose `nibfin-proposal-updated` dispatches are
   * filed; the dispatches of anyone else are ignored.
   */
  PROPOSAL_SENDERS?: string;
  /** The Durable Object binding of the job that files a run attempt's requests. */
  FILING_JOB?: JobNamespace;
  /** The App's client id and secret, for sign-in on the settings page. */
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  /** The Durable Object binding of the per-installation settings. */
  INSTALLATIONS?: ObjectNamespace;
  /** The OAuth client id and secret of the public Notion connection users authorize. */
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  /** The token Notion signs the public connection's webhooks with. */
  NOTION_EVENTS_VERIFICATION_TOKEN?: string;
  /** The Durable Object binding of the page index, one object per Notion workspace. */
  NOTION_WORKSPACES?: ObjectNamespace;
  /** The Durable Object binding of the job that files one change event into one repository. */
  SPEC_SYNC_JOB?: JobNamespace;
  /** The Durable Object binding of the job that files a repository's new alerts. */
  ALERT_JOB?: JobNamespace;
  /** The Durable Object binding of the shared public language release data, one object. */
  LANGUAGE_RELEASES?: JobNamespace;
  /** The Durable Object binding of the job that checks repositories for Language security updates, one object per installation. */
  LANGUAGE_JOB?: JobNamespace;
  /** The Durable Object binding of the shared object that matches every repository with Language security updates on against new releases, one object. */
  LANGUAGE_MATCH?: JobNamespace;
  /** The Durable Object binding of the job that checks repositories for Language version upgrades, one object per installation. */
  UPGRADE_JOB?: JobNamespace;
  /** The Durable Object binding of the shared object that matches every repository with Language version upgrades on against new upgrade numbers, one object. */
  UPGRADE_MATCH?: JobNamespace;
  /** The Durable Object binding of the job that files a repository's Dependency updates request, one object per repository. */
  UPDATES_JOB?: JobNamespace;
  /** The client id and secret of Plus's Sentry public integration, and the slug Sentry gave it. */
  SENTRY_INTEGRATION_CLIENT_ID?: string;
  SENTRY_INTEGRATION_CLIENT_SECRET?: string;
  SENTRY_INTEGRATION_SLUG?: string;
  /** The Durable Object binding of the index, one object per Sentry installation of the integration. */
  SENTRY_INSTALLATIONS?: ObjectNamespace;
};

/** The part of the Workers execution context that the handlers use. */
export type Context = {
  waitUntil(promise: Promise<unknown>): void;
};

type Handler = (request: Request, env: Env, ctx: Context) => Response | Promise<Response>;

/** Handlers keyed by method and exact path; the query string plays no part in the match. */
const routes = new Map<string, Handler>([
  ['GET /health', health],
  ['POST /github', github],
  ['POST /notion/events', notionEvents],
  ['GET /notion/connect', notionConnect],
  ['GET /notion/oauth/callback', notionCallback],
  ['POST /sentry', sentry],
  ['POST /sentry/integration', sentryIntegration],
  ['GET /sentry/connect', sentryConnect],
  ['GET /sentry/callback', sentryCallback],
  ['GET /settings/sentry/project', chooseSentryProject],
  ['POST /settings/sentry/project', saveSentryChoice],
  ['POST /settings/sentry/revoke', revokeSentry],
  ['GET /login', login],
  ['GET /login/callback', callback],
  ['POST /logout', logout],
  ['GET /settings', settings],
  ['POST /settings/mapping', saveMapping],
  ['POST /settings/mapping/delete', removeMapping],
  ['POST /settings/sentry', saveConnection],
  ['POST /settings/sentry/delete', removeConnection],
  ['POST /settings/notion', savePage],
  ['POST /settings/notion/delete', removePage],
  ['POST /settings/notion/revoke', revokeNotion],
  ['POST /settings/filing', saveFiling],
  ['POST /settings/filing/delete', removeFiling],
  ['POST /settings/proposal', saveProposal],
  ['POST /settings/proposal/delete', removeProposal],
  ['POST /settings/alerts', saveAlerts],
  ['POST /settings/alerts/delete', removeAlerts],
  ['POST /settings/updates', saveUpdates],
  ['POST /settings/updates/delete', removeUpdates],
  ['POST /settings/upgrades/auto', saveUpgradeAuto],
]);

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const { pathname } = new URL(request.url);
    const handler = routes.get(`${request.method} ${pathname}`);
    return handler ? handler(request, env, ctx) : new Response('not found', { status: 404 });
  },
};
