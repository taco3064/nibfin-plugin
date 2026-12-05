import { github } from './routes/github.ts';
import { health } from './routes/health.ts';
import { notion } from './routes/notion.ts';

/** The Worker's variables and secrets. Each one may be missing from a deployment. */
export type Env = {
  GITHUB_WEBHOOK_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Comma-separated `owner/repo` names whose delivered Issues trigger a retest. */
  RETEST_SOURCES?: string;
  /** The `owner/repo` that receives the retest dispatch. */
  RETEST_TARGET?: string;
  /** The token Notion signs its webhooks with; while unset, the route only accepts Notion's handshake. */
  NOTION_VERIFICATION_TOKEN?: string;
  /** The id of the Notion page whose updates are filed. */
  NOTION_PAGE_ID?: string;
  /** The `owner/repo` the "Proposal updated" request is filed in. */
  PROPOSAL_REPOSITORY?: string;
  /** The login assigned to a new "Proposal updated" request. */
  PROPOSAL_ASSIGNEE?: string;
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
]);

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    const { pathname } = new URL(request.url);
    const handler = routes.get(`${request.method} ${pathname}`);
    return handler ? handler(request, env, ctx) : new Response('not found', { status: 404 });
  },
};
