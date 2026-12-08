import { hmacSha256Matches } from '../signature.ts';

/**
 * Tells whether `header` (`sha256=` and the hex digest, as GitHub sends it in
 * `X-Hub-Signature-256` and Notion in `X-Notion-Signature`) is the HMAC-SHA256
 * signature of `body` under `secret`. Never throws: input that cannot be checked
 * counts as a mismatch.
 */
export async function verifySignature(secret: string, body: string, header: string | null): Promise<boolean> {
  // A header of another form, or a request without a body, is refused before any digest is computed.
  if (!header || !/^sha256=[0-9a-f]{64}$/.test(header) || !body) return false;
  try {
    return await hmacSha256Matches(secret, header.slice('sha256='.length), new TextEncoder().encode(body));
  } catch {
    return false;
  }
}
