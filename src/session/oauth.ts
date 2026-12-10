/*
 * The App's user authorization (GitHub's web flow): the address that asks the user to authorize,
 * and the exchange of the returned code for a user access token.
 */
import { ATTEMPT_TIMEOUT_MS, ATTEMPTS, githubRequest, type Failure } from '../github/app.ts';

export type Client = { id: string; secret: string };

export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state });
  return `https://github.com/login/oauth/authorize?${query}`;
}

/** The answer is JSON when GitHub honours `Accept`; the form-encoded body is read as well. */
function parseGrant(text: string): { access_token?: unknown; expires_in?: unknown } {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

export type Grant = { ok: true; token: string; expiresIn: number | null } | Failure;

/** Exchanges the code, retrying on a network error, a timeout or a non-2xx answer. */
export async function exchangeCode(client: Client, code: string): Promise<Grant> {
  let status: number | null = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'User-Agent': 'nibfin-plus' },
        body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, code }),
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      const text = await response.text();
      status = response.status;
      if (!response.ok) continue;
      // A refused code is answered with 200 and an error, which sending it again cannot mend.
      const grant = parseGrant(text);
      if (typeof grant.access_token !== 'string' || !grant.access_token) break;
      const expiresIn = Number(grant.expires_in);
      return { ok: true, token: grant.access_token, expiresIn: expiresIn > 0 ? Math.floor(expiresIn) : null };
    } catch {
      status = null;
    }
  }
  return { ok: false, reason: 'github-api-failed', step: 'oauth', status };
}

/** Who the user token belongs to. */
export async function signedInUser(token: string): Promise<{ ok: true; id: number; login: string } | Failure> {
  const answer = await githubRequest({ step: 'user', method: 'GET', path: '/user', bearer: token });
  if (!answer.ok) return answer;
  const user = answer.data as { id?: unknown; login?: unknown } | null;
  if (typeof user?.id !== 'number' || typeof user.login !== 'string') {
    return { ok: false, reason: 'github-api-failed', step: 'user', status: answer.status };
  }
  return { ok: true, id: user.id, login: user.login };
}
