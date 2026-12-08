/**
 * Whether `hexDigest` (64 hex characters) is the HMAC-SHA256 of `data` keyed with the UTF-8 bytes of
 * `secret`. The webhook signature checks share it; each one validates its own header format first.
 */
export async function hmacSha256Matches(secret: string, hexDigest: string, data: Parameters<typeof crypto.subtle.verify>[3]): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const digest = new Uint8Array(hexDigest.length / 2);
  for (let i = 0; i < digest.length; i += 1) digest[i] = parseInt(hexDigest.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify('HMAC', key, digest, data);
}
