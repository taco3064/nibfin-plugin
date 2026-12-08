import { hmacSha256Matches } from '../signature.ts';

const SIGNATURE = /^[0-9a-f]{64}$/;

/**
 * Whether `signature` (the `Sentry-Hook-Signature` header) is the HMAC-SHA256 of the exact body
 * bytes, keyed with the integration's client secret, as 64 lowercase hex characters.
 */
export async function signatureValid(secret: string, signature: string | null, raw: ArrayBuffer): Promise<boolean> {
  if (signature === null || !SIGNATURE.test(signature)) return false;
  return hmacSha256Matches(secret, signature, raw);
}
