/*
 * What the signed-in user reaches, read live with the user's own token: the installations of the
 * App and their repositories, with the user's admin permission. A list the budget cuts short is
 * marked as such, and what it did not reach counts as not reachable.
 */
import { githubRequest, type Failure } from '../github/app.ts';
import type { Budget } from './budget.ts';
import { userOf, type Owner } from './defaults.ts';

export type Installation = {
  id: number;
  login: string;
  /** The account, when it is a person's. */
  account: Owner | null;
  /** What the installation accepted, by permission name. */
  permissions: Record<string, unknown>;
  /** The installation's settings page on GitHub, when the answer names one. */
  url: string | null;
};
export type Repository = { id: number; fullName: string; admin: boolean };
export type Listing<T> = { ok: true; items: T[]; truncated: boolean } | Failure;

const PER_PAGE = 100;

/** Reads pages of `path` until the last one, until `enough` of what was read, or the budget's end. */
async function list<T>(
  token: string,
  budget: Budget,
  path: string,
  key: string,
  read: (item: Record<string, unknown>) => T,
  enough: (items: T[]) => boolean = () => false,
): Promise<Listing<T>> {
  const items: T[] = [];
  for (let page = 1; budget.takeGithub(); page += 1) {
    const answer = await githubRequest({
      step: 'user',
      method: 'GET',
      path: `${path}?per_page=${PER_PAGE}&page=${page}`,
      bearer: token,
    });
    if (!answer.ok) return answer;
    const found = (answer.data as Record<string, unknown> | null)?.[key];
    if (!Array.isArray(found)) return { ok: false, reason: 'github-api-failed', step: 'user', status: answer.status };
    items.push(...found.map(read));
    if (found.length < PER_PAGE || enough(items)) return { ok: true, items, truncated: false };
  }
  return { ok: true, items, truncated: true };
}

export const userInstallations = (token: string, budget: Budget): Promise<Listing<Installation>> =>
  list(token, budget, '/user/installations', 'installations', (item) => ({
    id: item.id as number,
    login: String((item.account as { login?: unknown } | null)?.login ?? ''),
    account: userOf(item.account),
    permissions: (item.permissions ?? {}) as Record<string, unknown>,
    url: typeof item.html_url === 'string' && item.html_url.startsWith('https://github.com/') ? item.html_url : null,
  }));

export const installationRepositories = (
  token: string,
  budget: Budget,
  installationId: number,
  enough?: (items: Repository[]) => boolean,
): Promise<Listing<Repository>> =>
  list(token, budget, `/user/installations/${installationId}/repositories`, 'repositories', (item) => ({
    id: item.id as number,
    fullName: String(item.full_name),
    admin: (item.permissions as { admin?: unknown } | undefined)?.admin === true,
  }), enough);
