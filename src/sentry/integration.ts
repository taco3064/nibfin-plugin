/*
 * The calls Plus makes as its Sentry public integration (Proposal R13.6): exchanging the code of an
 * installation for a token, getting a new token, and finishing the installation. All go to
 * `sentry.io`, each is one attempt with a time limit, and a failure names only the status, never a
 * body.
 */
import type { Env } from '../index.ts';
import { isRecord } from './payload.ts';

/** The public integration: its client id and secret, and the slug of its install address. */
export type SentryApp = { clientId: string; clientSecret: string; slug: string };

export type AppEnv = Pick<Env, 'SENTRY_INTEGRATION_CLIENT_ID' | 'SENTRY_INTEGRATION_CLIENT_SECRET' | 'SENTRY_INTEGRATION_SLUG'>;

export type TokenGrant = { token: string; expiresAt: string };

/** `status` is null when no answer arrived. */
export type SentryAnswer<T> = { ok: true; data: T } | { ok: false; status: number | null };

const API = 'https://sentry.io/api/0/';
const TIMEOUT_MS = 5000;
const INSTALLATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Printable ASCII without spaces, which is what an HTTP header can carry. */
const TOKEN = /^[\x21-\x7e]{1,2048}$/;
/** How long the signed request for a new token is valid. */
const JWT_SECONDS = 60;

/** The integration's settings, or null while any of them is missing. */
export function sentryApp(env: AppEnv): SentryApp | null {
  const { SENTRY_INTEGRATION_CLIENT_ID: clientId, SENTRY_INTEGRATION_CLIENT_SECRET: clientSecret, SENTRY_INTEGRATION_SLUG: slug } = env;
  return clientId && clientSecret && slug ? { clientId, clientSecret, slug } : null;
}

/** Whether `value` has the form of a Sentry installation id, the only form that may enter a path. */
export const isInstallationId = (value: unknown): value is string => typeof value === 'string' && INSTALLATION.test(value);

/** Where a user installs the integration; Sentry sends `state` back unchanged. */
export const installUrl = ({ slug }: SentryApp, state: string): string =>
  `https://sentry.io/sentry-apps/${encodeURIComponent(slug)}/external-install/?${new URLSearchParams({ state })}`;

async function send(method: 'POST' | 'PUT', path: string, body: unknown, bearer?: string): Promise<SentryAnswer<unknown>> {
  try {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'nibfin-plus',
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, status: response.status };
    }
    return { ok: true, data: await response.json() };
  } catch {
    return { ok: false, status: null };
  }
}

const authorizations = (installationId: string) => `sentry-app-installations/${installationId}/authorizations/`;

function grant(answer: SentryAnswer<unknown>): SentryAnswer<TokenGrant> {
  if (!answer.ok) return answer;
  const { token, expiresAt } = isRecord(answer.data) ? answer.data : {};
  if (typeof token !== 'string' || !TOKEN.test(token) || typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    return { ok: false, status: null };
  }
  return { ok: true, data: { token, expiresAt } };
}

/** Exchanges the code of an installation. Sentry accepts a code once, so this is never repeated. */
export async function exchangeSentryCode(app: SentryApp, installationId: string, code: string): Promise<SentryAnswer<TokenGrant>> {
  return grant(await send('POST', authorizations(installationId), {
    grant_type: 'authorization_code',
    code,
    client_id: app.clientId,
    client_secret: app.clientSecret,
  }));
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

async function clientJwt({ clientId, clientSecret }: Pick<SentryApp, 'clientId' | 'clientSecret'>): Promise<string> {
  const utf8 = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: clientId, sub: clientId, iat: now, exp: now + JWT_SECONDS, jti: crypto.randomUUID() };
  const signed = [{ alg: 'HS256', typ: 'JWT' }, claims].map((part) => base64url(utf8.encode(JSON.stringify(part)))).join('.');
  const key = await crypto.subtle.importKey('raw', utf8.encode(clientSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${signed}.${base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(signed))))}`;
}

/**
 * A new token for an installation, asked with a request signed by the client secret. It needs no
 * refresh token, so it still works after an earlier answer was lost. Sentry ends the previous token.
 */
export async function newSentryToken(app: Pick<SentryApp, 'clientId' | 'clientSecret'>, installationId: string): Promise<SentryAnswer<TokenGrant>> {
  return grant(await send(
    'POST',
    authorizations(installationId),
    { grant_type: 'urn:sentry:params:oauth:grant-type:jwt-bearer' },
    await clientJwt(app),
  ));
}

/** Marks the installation as installed and answers with the slug of its organization. */
export async function finishInstallation(installationId: string, token: string): Promise<SentryAnswer<string>> {
  const answer = await send('PUT', `sentry-app-installations/${installationId}/`, { status: 'installed' }, token);
  if (!answer.ok) return answer;
  const organization = isRecord(answer.data) && isRecord(answer.data.organization) ? answer.data.organization.slug : undefined;
  return typeof organization === 'string' ? { ok: true, data: organization } : { ok: false, status: null };
}
