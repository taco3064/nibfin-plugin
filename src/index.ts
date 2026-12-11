export { FilingJob } from './filing/job.ts';
export { PlusInstallation } from './settings/store.ts';
export { SpecSyncJob } from './notion/job.ts';
export { NotionWorkspace } from './notion/workspace.ts';
import { github } from './routes/github.ts';
import { health } from './routes/health.ts';
import { callback, login, logout } from './routes/login.ts';
import { notion } from './routes/notion.ts';
import { notionEvents } from './routes/notion-events.ts';
import { notionCallback, notionConnect } from './routes/notion-oauth.ts';
import { sentry } from './routes/sentry.ts';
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
   * Comma-separated `owner/repo` names whose verified commits or delivered Issues trigger a retest
   * while they have no saved retest mapping.
   */
  RETEST_SOURCES?: string;
  /** The `owner/repo` that receives the retest dispatch of those repositories. */
  RETEST_TARGET?: string;
  /** The token Notion signs its webhooks with; while unset, the route only accepts Notion's handshake. */
  NOTION_VERIFICATION_TOKEN?: string;
  /** The id of the Notion page whose updates are filed. */
  NOTION_PAGE_ID?: string;
  /** The `owner/repo` the "Spec updated" request of that page is filed in. */
  PROPOSAL_REPOSITORY?: string;
  /** The login assigned to a new request filed from these variables. */
  PROPOSAL_ASSIGNEE?: string;
  /**
   * Comma-separated logins of the Nibfin App bots whose `nibfin-proposal-updated` dispatches are
   * filed; the dispatches of anyone else are ignored.
   */
  PROPOSAL_SENDERS?: string;
  /** The Sentry internal integration's client secret, which signs its webhooks. */
  SENTRY_CLIENT_SECRET?: string;
  /** Reads an error's latest event to verify it; without it every request is unverified. */
  SENTRY_API_TOKEN?: string;
  /** The Sentry project whose new errors are filed. */
  SENTRY_PROJECT_SLUG?: string;
  /** The `owner/repo` the "Website error" requests are filed in. */
  SENTRY_TARGET?: string;
  /** The `owner/repo` whose `e2e.yml` runs have their requests filed while it has no saved filing setting. */
  FILING_REPOSITORY?: string;
  /** `log` only logs what would be filed; `write` files it. Anything else turns filing off. */
  PLUS_FILING?: string;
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
  ['POST /notion', notion],
  ['POST /notion/events', notionEvents],
  ['GET /notion/connect', notionConnect],
  ['GET /notion/oauth/callback', notionCallback],
  ['POST /sentry', sentry],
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
]);

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const { pathname } = new URL(request.url);
    const handler = routes.get(`${request.method} ${pathname}`);
    return handler ? handler(request, env, ctx) : new Response('not found', { status: 404 });
  },
};
