/*
 * Connecting the signed-in user's own Notion with OAuth, for one installation. Only an admin of one
 * of the installation's repositories may connect, checked live before the redirect and again when
 * Notion sends the user back.
 */
import { createElement } from 'react';
import type { Env } from '../index.ts';
import { authorizeUrl, exchangeCode, type NotionClient } from '../notion/api.ts';
import { MAX_ROUTE_GITHUB_CALLS } from '../notion/budget.ts';
import {
  openSession,
  openState,
  randomState,
  readCookie,
  SESSION_COOKIE,
  setCookie,
  signState,
  STATE_SECONDS,
  type Session,
} from '../session/cookie.ts';
import { Budget } from '../settings/budget.ts';
import { log } from '../settings/log.ts';
import { installationRepositories, userInstallations } from '../settings/reach.ts';
import { putNotionAuth, type ObjectNamespace } from '../settings/store.ts';
import { SignInPage } from '../ui/pages/sign-in.tsx';
import { client, message, page, redirect } from './page.ts';

export const NOTION_STATE_COOKIE = '__Host-plus-notion-state';
const FAILED = 'Notion connection failed, try again.';

type Visit = { secret: string; session: Session; notion: NotionClient; objects: ObjectNamespace };

async function visit(request: Request, env: Env): Promise<Visit | Response> {
  const app = client(env);
  if (app instanceof Response) return app;
  const { NOTION_CLIENT_ID: id, NOTION_CLIENT_SECRET: secret, INSTALLATIONS: objects } = env;
  if (!id || !secret || !objects) {
    log('app-config-missing');
    return new Response('not configured', { status: 503 });
  }
  const session = await openSession(app.secret, readCookie(request, SESSION_COOKIE));
  if (!session) return page(403, createElement(SignInPage));
  return { secret: app.secret, session, notion: { id, secret }, objects };
}

/** The answer when the user is not an admin of any repository of the installation, or null. */
async function notAdmin(session: Session, budget: Budget, installationId: number): Promise<Response | null> {
  const installations = await userInstallations(session.token, budget);
  if (!installations.ok) return message(502, 'GitHub could not be reached, try again.');
  if (!installations.items.some((item) => item.id === installationId)) return message(404, 'No such installation.');
  const repositories = await installationRepositories(session.token, budget, installationId, (items) => items.some((item) => item.admin));
  if (!repositories.ok) return message(502, 'GitHub could not be reached, try again.');
  if (repositories.items.some((item) => item.admin)) return null;
  return message(403, 'You need admin permission on a repository of this installation.');
}

const redirectUri = (request: Request) => `${new URL(request.url).origin}/notion/oauth/callback`;

export async function notionConnect(request: Request, env: Env): Promise<Response> {
  const context = await visit(request, env);
  if (context instanceof Response) return context;
  const requested = new URL(request.url).searchParams.get('installation') ?? '';
  if (!/^[1-9]\d{0,15}$/.test(requested)) return message(404, 'No such installation.');
  const refused = await notAdmin(context.session, new Budget(MAX_ROUTE_GITHUB_CALLS, 0), Number(requested));
  if (refused) return refused;
  const state = randomState();
  // The installation travels with the state in the signed cookie, not through Notion.
  const cookie = await signState(context.secret, `${requested}_${state}`, Date.now() + STATE_SECONDS * 1000);
  return redirect(
    authorizeUrl(context.notion.id, redirectUri(request), state),
    [setCookie(NOTION_STATE_COOKIE, cookie, STATE_SECONDS)],
  );
}

export async function notionCallback(request: Request, env: Env): Promise<Response> {
  const context = await visit(request, env);
  if (context instanceof Response) return context;
  const clear = setCookie(NOTION_STATE_COOKIE, '', 0);
  const query = new URL(request.url).searchParams;
  const held = await openState(context.secret, readCookie(request, NOTION_STATE_COOKIE));
  const [, installation, state] = /^(\d+)_(.+)$/.exec(held ?? '') ?? [];
  if (!installation || query.get('state') !== state) return message(400, FAILED, [['Set-Cookie', clear]]);
  const installationId = Number(installation);
  const { session, notion, objects } = context;
  const budget = new Budget(MAX_ROUTE_GITHUB_CALLS, 1);
  const refused = await notAdmin(session, budget, installationId);
  if (refused) {
    refused.headers.append('Set-Cookie', clear);
    return refused;
  }
  const failed = (status: number | null) => {
    log('notion-connect-failed', { installation: installationId, status });
    return message(502, FAILED, [['Set-Cookie', clear]]);
  };
  const grant = await exchangeCode(notion, query.get('code') ?? '', redirectUri(request));
  if (!grant.ok) return failed(grant.status);
  try {
    await putNotionAuth(installationId, { objects, budget }, {
      ...grant.data,
      authorizedBy: { id: session.userId, login: session.login },
      authorizedAt: new Date().toISOString(),
    });
  } catch {
    return failed(null);
  }
  log('notion-connected', { installation: installationId });
  return redirect(`/settings?installation=${installationId}`, [clear]);
}
