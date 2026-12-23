/*
 * Reads one page of the alerts of a function that are open now, from GitHub's list of the
 * repository, for the one-time read when the function starts to apply. Each alert is reduced to the
 * fields a webhook alert keeps, by the same parsers. The pages are followed by the cursor of the
 * `Link` header, which the Dependabot list takes in place of a page number.
 */
import { CallFailed } from '../filing/client.ts';
import { githubRequest } from '../github/app.ts';
import type { AlertFunction } from '../settings/store.ts';
import { codeqlAlert, commitOf } from './codeql.ts';
import { dependabotAlert } from './dependabot.ts';
import { fields, positive } from './payload.ts';
import type { Alert } from './types.ts';

const API_ORIGIN = 'https://api.github.com';
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NEXT = /<([^>]*)>\s*;\s*rel="next"/;

/** The alerts of a page and the path of the next one, or `unavailable` where GitHub refuses the list. */
export type Page = { alerts: Alert[]; next: string | null } | 'unavailable';

/** The list of the function: Dependabot's, or CodeQL's on the default branch, which is what no `ref` selects. */
const listPath = (name: AlertFunction, fullName: string) =>
  `/repos/${fullName}/${name === 'codeql' ? 'code-scanning' : 'dependabot'}/alerts`;
const firstQuery = (name: AlertFunction) => (name === 'codeql' ? 'state=open&tool_name=CodeQL&per_page=100' : 'state=open&per_page=100');

/** The alert as the request lists it, or null for an item that is not an open alert of the function. */
function alertOf(name: AlertFunction, item: unknown): Alert | null {
  const found = fields(item);
  const { number } = found;
  if (!positive(number) || found.state !== 'open') return null;
  if (name === 'dependabot') return dependabotAlert(found, number);
  if (fields(found.tool).name !== 'CodeQL' || found.dismissed_at) return null;
  return codeqlAlert(found, number, commitOf(fields(found.most_recent_instance).commit_sha));
}

/**
 * The path of the next page, taken from the `Link` header only when it names the same list on
 * GitHub's API: only a path and query are ever used, so a token is never sent elsewhere.
 */
function nextPath(link: string | null | undefined, path: string): string | null {
  const url = NEXT.exec(link ?? '')?.[1];
  if (url === undefined) return null;
  let found: URL;
  try {
    found = new URL(url);
  } catch {
    throw new Error('the next page of the alerts is not a URL');
  }
  if (found.origin !== API_ORIGIN || found.pathname.toLowerCase() !== path.toLowerCase()) {
    throw new Error('the next page of the alerts is not the same list');
  }
  return `${found.pathname}${found.search}`;
}

/**
 * Reads the page at `next`, or the first one. Throws on any failure other than a refused list:
 * 403, 404 and 422 mean the repository does not have what the function reads, which the read
 * leaves for a later try.
 */
export async function existingPage(token: string, fullName: string, name: AlertFunction, next: string | null): Promise<Page> {
  if (!REPOSITORY.test(fullName)) throw new Error('the repository name is not usable');
  const path = listPath(name, fullName);
  // GitHub names the repository as it is now, which may differ from the stored name in case.
  if (next !== null && !next.toLowerCase().startsWith(`${path}?`.toLowerCase())) throw new Error('the stored page is not of this list');
  const answer = await githubRequest({ step: 'alerts', method: 'GET', path: next ?? `${path}?${firstQuery(name)}`, bearer: token });
  if (!answer.ok) {
    if (answer.status === 403 || answer.status === 404 || answer.status === 422) return 'unavailable';
    throw new CallFailed('the open alerts could not be read', answer);
  }
  if (!Array.isArray(answer.data)) throw new Error('the list of alerts is not a list');
  return {
    alerts: answer.data.flatMap((item) => alertOf(name, item) ?? []),
    next: nextPath(answer.link, path),
  };
}
