/*
 * The sign-in cookies. Both keys are derived from the App's client secret with HKDF-SHA-256, each
 * under its own label. The session cookie is encrypted with AES-GCM because it carries the user's
 * access token; the OAuth state cookie is signed. An expired or altered cookie counts as absent.
 */
import { hmacSha256Matches } from '../signature.ts';

export const STATE_COOKIE = '__Host-plus-state';
export const SESSION_COOKIE = '__Host-plus-session';
export const STATE_SECONDS = 600;
export const SESSION_SECONDS = 3600;

const SESSION_INFO = 'nibfin-plus session v1';
const STATE_INFO = 'nibfin-plus state v1';
const IV_BYTES = 12;

/** `exp` is in milliseconds since the epoch. */
export type Session = { userId: number; login: string; token: string; exp: number };

const utf8 = (text: string) => new TextEncoder().encode(text);

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

const decode = (text: string) =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));

async function derive(secret: string, info: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', utf8(secret), 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(info) }, key, 256);
}

const sessionKey = async (secret: string) =>
  crypto.subtle.importKey('raw', await derive(secret, SESSION_INFO), 'AES-GCM', false, ['encrypt', 'decrypt']);

/** The state key as text, the form the shared HMAC check takes. */
const stateKey = async (secret: string) => encode(new Uint8Array(await derive(secret, STATE_INFO)));

export async function sealSession(secret: string, session: Session): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await sessionKey(secret),
    utf8(JSON.stringify(session)),
  );
  return encode(new Uint8Array([...iv, ...new Uint8Array(sealed)]));
}

export async function openSession(secret: string, value: string | null): Promise<Session | null> {
  if (!value) return null;
  try {
    const bytes = decode(value);
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES) },
      await sessionKey(secret),
      bytes.slice(IV_BYTES),
    );
    const session = JSON.parse(new TextDecoder().decode(opened)) as Session;
    return session.exp > Date.now() ? session : null;
  } catch {
    return null;
  }
}

/** The cookie value that holds `state` until `exp`: `<state>.<exp>.<hex HMAC of the two>`. */
export async function signState(secret: string, state: string, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(await stateKey(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(`${state}.${exp}`)));
  return `${state}.${exp}.${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** The state the cookie holds, or null when it is absent, altered or expired. */
export async function openState(secret: string, value: string | null): Promise<string | null> {
  const match = /^([A-Za-z0-9_-]+)\.(\d+)\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!match) return null;
  const [, state = '', exp = '', mac = ''] = match;
  if (!await hmacSha256Matches(await stateKey(secret), mac, utf8(`${state}.${exp}`))) return null;
  return Number(exp) > Date.now() ? state : null;
}

export function randomState(): string {
  return encode(crypto.getRandomValues(new Uint8Array(24)));
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of request.headers.get('Cookie')?.split(';') ?? []) {
    const at = part.indexOf('=');
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** A `Set-Cookie` value; a `maxAge` of 0 removes the cookie. */
export function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
