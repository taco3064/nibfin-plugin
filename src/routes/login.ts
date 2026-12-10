/* Sign-in with GitHub through the App's user authorization, and sign-out. */
import type { Env } from '../index.ts';
import {
  openState,
  randomState,
  readCookie,
  sealSession,
  SESSION_COOKIE,
  SESSION_SECONDS,
  setCookie,
  signState,
  STATE_COOKIE,
  STATE_SECONDS,
} from '../session/cookie.ts';
import { authorizeUrl, exchangeCode, signedInUser } from '../session/oauth.ts';
import type { Failure } from '../github/app.ts';
import { log } from '../settings/log.ts';
import { client, message, redirect, sameOrigin } from './page.ts';

export async function login(request: Request, env: Env): Promise<Response> {
  const app = client(env);
  if (app instanceof Response) return app;
  const state = randomState();
  const cookie = await signState(app.secret, state, Date.now() + STATE_SECONDS * 1000);
  const callbackUrl = `${new URL(request.url).origin}/login/callback`;
  return redirect(authorizeUrl(app.id, callbackUrl, state), [setCookie(STATE_COOKIE, cookie, STATE_SECONDS)]);
}

export async function callback(request: Request, env: Env): Promise<Response> {
  const app = client(env);
  if (app instanceof Response) return app;
  const clear = setCookie(STATE_COOKIE, '', 0);
  const query = new URL(request.url).searchParams;
  const state = await openState(app.secret, readCookie(request, STATE_COOKIE));
  if (!state || query.get('state') !== state) {
    return message(400, 'Sign-in failed, try again.', [['Set-Cookie', clear]]);
  }
  const failed = (failure: Failure) => {
    log('sign-in-failed', { step: failure.step, status: failure.status });
    return message(502, 'Sign-in failed, try again.', [['Set-Cookie', clear]]);
  };
  const grant = await exchangeCode(app, query.get('code') ?? '');
  if (!grant.ok) return failed(grant);
  const user = await signedInUser(grant.token);
  if (!user.ok) return failed(user);
  const seconds = Math.min(SESSION_SECONDS, grant.expiresIn ?? SESSION_SECONDS);
  const session = await sealSession(app.secret, {
    userId: user.id,
    login: user.login,
    token: grant.token,
    exp: Date.now() + seconds * 1000,
  });
  return redirect('/settings', [setCookie(SESSION_COOKIE, session, seconds), clear]);
}

export function logout(request: Request, env: Env): Response {
  const app = client(env);
  if (app instanceof Response) return app;
  if (!sameOrigin(request)) return message(403, 'The request did not come from this site.');
  return redirect('/settings', [setCookie(SESSION_COOKIE, '', 0)]);
}
