import type { Region } from './connection.ts';

/** `sentry.io` answers for every region, for reads made before the organization's region is known. */
export type Host = Region | 'sentry.io';

/** The only hosts the token is sent to. */
const BASES: Record<Host, string> = {
  'sentry.io': 'https://sentry.io/api/0/',
  'us': 'https://us.sentry.io/api/0/',
  'de': 'https://de.sentry.io/api/0/',
};
/** One first attempt and three retries, each time-limited, as for GitHub calls. */
const ATTEMPTS = 4;
const ATTEMPT_TIMEOUT_MS = 2000;

/** A failed read; `status` is null when no answer arrived. */
export class SentryApiError extends Error {
  readonly status: number | null;

  constructor(status: number | null) {
    super(`sentry api: ${status === null ? 'no response' : `HTTP ${status}`}`);
    this.status = status;
  }
}

/**
 * Reads one JSON document from the Sentry API of `host`. The token goes only to that fixed host; a
 * failure names only the status, never a response body.
 */
export async function sentryGet(token: string, host: Host, path: string, attempts = ATTEMPTS): Promise<unknown> {
  let status: number | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${BASES[host]}${path}`, {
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
  throw new SentryApiError(status);
}
