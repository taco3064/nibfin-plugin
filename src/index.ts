import { health } from './routes/health.ts';

type Handler = (request: Request) => Response | Promise<Response>;

/** Handlers keyed by method and exact path; the query string plays no part in the match. */
const routes = new Map<string, Handler>([
  ['GET /health', health],
]);

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const handler = routes.get(`${request.method} ${pathname}`);
    return handler ? handler(request) : new Response('not found', { status: 404 });
  },
};
