/*
 * What the sign-in and settings routes share: the HTML answers, the configuration they need and
 * the check against cross-site requests.
 */
import { createElement, type ReactNode } from 'react';
import type { Env } from '../index.ts';
import type { Client } from '../session/oauth.ts';
import { log } from '../settings/log.ts';
import { renderDocument } from '../ui/document.tsx';
import { MessagePage } from '../ui/pages/message.tsx';

export function page(status: number, body: ReactNode, headers: [string, string][] = []): Response {
  return new Response(renderDocument(body), {
    status,
    headers: [
      ['Content-Type', 'text/html; charset=utf-8'],
      ['Content-Security-Policy', 'default-src \'none\'; form-action \'self\'; style-src \'unsafe-inline\'; font-src \'self\'; img-src \'self\''],
      ['X-Frame-Options', 'DENY'],
      ['Cache-Control', 'no-store'],
      ...headers,
    ],
  });
}

export const message = (status: number, text: string, headers?: [string, string][]): Response =>
  page(status, createElement(MessagePage, { text }), headers);

export function redirect(location: string, cookies: string[] = []): Response {
  return new Response(null, {
    status: 303,
    headers: [['Location', location], ...cookies.map((cookie): [string, string] => ['Set-Cookie', cookie])],
  });
}

/** The App's client id and secret, or the answer of a deployment without them. */
export function client(env: Env): Client | Response {
  const { GITHUB_APP_CLIENT_ID: id, GITHUB_APP_CLIENT_SECRET: secret } = env;
  if (id && secret) return { id, secret };
  log('app-config-missing');
  return new Response('not configured', { status: 503 });
}

/** Whether the request was sent by a page of the Worker itself. */
export function sameOrigin(request: Request): boolean {
  return request.headers.get('Origin') === new URL(request.url).origin;
}
