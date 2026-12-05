const SIGNATURE = /^[0-9a-f]{64}$/;

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Whether `signature` (the `Sentry-Hook-Signature` header) is the HMAC-SHA256 of the exact body
 * bytes, keyed with the integration's client secret, as 64 lowercase hex characters.
 */
export async function signatureValid(secret: string, signature: string | null, raw: ArrayBuffer): Promise<boolean> {
  if (signature === null || !SIGNATURE.test(signature)) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, hexBytes(signature), raw);
}
