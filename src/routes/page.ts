/*
 * What the sign-in and settings routes share: the HTML answers, the configuration they need and
 * the check against cross-site requests.
 */
import type { Env } from '../index.ts';
import type { Client } from '../session/oauth.ts';
import { log } from '../settings/log.ts';

/** HTML that is already safe to put in a page. */
export type Html = { html: string };

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };

type Part = Html | Html[] | string | number;

/** A template in which every inserted string or number is escaped. */
export function html(strings: TemplateStringsArray, ...parts: Part[]): Html {
  const text = (part: Part): string => {
    if (Array.isArray(part)) return part.map(text).join('');
    if (typeof part === 'object') return part.html;
    return String(part).replace(/[&<>"']/g, (char) => ESCAPES[char] as string);
  };
  return { html: strings.reduce((out, chunk, at) => out + text(parts[at - 1] as Part) + chunk) };
}

export function page(status: number, body: Html, headers: [string, string][] = []): Response {
  const document = html`<!doctype html><html lang="en"><meta charset="utf-8"><title>Nibfin Plus settings</title><body>${body}</body></html>`;
  return new Response(document.html, {
    status,
    headers: [
      ['Content-Type', 'text/html; charset=utf-8'],
      ['Content-Security-Policy', 'default-src \'none\'; form-action \'self\'; style-src \'unsafe-inline\''],
      ['X-Frame-Options', 'DENY'],
      ['Cache-Control', 'no-store'],
      ...headers,
    ],
  });
}

export const message = (status: number, text: string, headers?: [string, string][]): Response =>
  page(status, html`<p>${text}</p><p><a href="/settings">Settings</a></p>`, headers);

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
