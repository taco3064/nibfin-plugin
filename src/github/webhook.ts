import { verify } from '@octokit/webhooks-methods';

/**
 * Tells whether `header` (the `X-Hub-Signature-256` value) is the HMAC-SHA256
 * signature of `body` under the webhook secret. Never throws: input that cannot
 * be checked counts as a mismatch.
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
