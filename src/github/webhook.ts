import { verify } from '@octokit/webhooks-methods';

/**
 * Tells whether `header` (`sha256=` and the hex digest, as GitHub sends it in
 * `X-Hub-Signature-256` and Notion in `X-Notion-Signature`) is the HMAC-SHA256
 * signature of `body` under `secret`. Never throws: input that cannot be checked
 * counts as a mismatch.
 */
export async function verifySignature(secret: string, body: string, header: string | null): Promise<boolean> {
  // The library throws on empty or unparsable input, so such requests are refused before it.
  if (!header || !/^sha256=[0-9a-f]{64}$/.test(header) || !body) return false;
  try {
    return await verify(secret, body, header);
  } catch {
    return false;
  }
}
