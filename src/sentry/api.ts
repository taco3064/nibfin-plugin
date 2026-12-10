import type { Region } from './connection.ts';

/** The only hosts the token is sent to. */
const BASES: Record<Region, string> = {
  us: 'https://us.sentry.io/api/0/',
  de: 'https://de.sentry.io/api/0/',
};
/** One first attempt and three retries, each time-limited, as for GitHub calls. */
const ATTEMPTS = 4;
const ATTEMPT_TIMEOUT_MS = 2000;

/**
 * Reads one JSON document from the Sentry API of `region`. The token goes only to that region's
 * fixed host; a failure names only the status, never a response body.
 */
export async function sentryGet(token: string, region: Region, path: string): Promise<unknown> {
  let status: number | null = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(`${BASES[region]}${path}`, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'nibfin-plus', 'Authorization': `Bearer ${token}` },
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      const text = await response.text();
      status = response.status;
      if (response.ok) return JSON.parse(text);
    } catch (error) {
      // A SyntaxError means an answer arrived but was not JSON, so its status still stands.
      if (!(error instanceof SyntaxError)) status = null;
    }
  }
  throw new Error(`sentry api: ${status === null ? 'no response' : `HTTP ${status}`}`);
}
