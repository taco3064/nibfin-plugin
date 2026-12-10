/*
 * The same-admin rule: both repositories of a mapping have the App installed, and the same admin
 * set it. `checkMapping` applies it when a mapping is saved; `mappingActive` before one is used.
 */
import { githubRequest, installationTokenFor, type Failure } from '../github/app.ts';
import type { Env } from '../index.ts';
import type { Budget } from './budget.ts';
import { installationRepositories, userInstallations, type Repository } from './reach.ts';
import type { Mapping, RepositoryRef } from './store.ts';

export type Refusal = 'not-installed' | 'not-admin';
export type Checked<T> = ({ ok: true } & T) | { ok: false; refusal: Refusal } | Failure;

/** The repository of `installationId` that `matches`, if the user reaches it and is its admin. */
export async function adminRepository(
  token: string,
  budget: Budget,
  installationId: number,
  matches: (repository: Repository) => boolean,
): Promise<Checked<{ repository: RepositoryRef }>> {
  const listing = await installationRepositories(token, budget, installationId, (items) => items.some(matches));
  if (!listing.ok) return listing;
  const found = listing.items.find(matches);
  if (!found) return { ok: false, refusal: 'not-installed' };
  if (!found.admin) return { ok: false, refusal: 'not-admin' };
  return { ok: true, repository: { installationId, repositoryId: found.id, fullName: found.fullName } };
}

/**
 * Whether the user may map `source` to `target` (`owner/repo`), read live with the user's token.
 * An account has at most one installation of the App, so the target's owner names its.
 */
export async function checkMapping(
  token: string,
  budget: Budget,
  source: { installationId: number; repositoryId: number },
  target: string,
): Promise<Checked<{ source: RepositoryRef; target: RepositoryRef }>> {
  const installations = await userInstallations(token, budget);
  if (!installations.ok) return installations;
  const name = target.toLowerCase();
  const owner = name.slice(0, name.indexOf('/'));
  const targetInstallation = installations.items.find((installation) => installation.login.toLowerCase() === owner);
  if (!targetInstallation || !installations.items.some((installation) => installation.id === source.installationId)) {
    return { ok: false, refusal: 'not-installed' };
  }
  const from = await adminRepository(token, budget, source.installationId, (item) => item.id === source.repositoryId);
  if (!from.ok) return from;
  const to = await adminRepository(token, budget, targetInstallation.id, (item) => item.fullName.toLowerCase() === name);
  if (!to.ok) return to;
  return { ok: true, source: from.repository, target: to.repository };
}

/**
 * Whether the mapping may be acted on now: its setter is still admin of both repositories, and a
 * token can still be issued for each. GitHub sends no event for a lost permission, so a function
 * calls this before it acts. Any failure counts as inactive.
 */
export async function mappingActive(env: Env, mapping: Mapping): Promise<boolean> {
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) return false;
  for (const side of [mapping.source, mapping.target]) {
    const token = await installationTokenFor(
      { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY },
      side.installationId,
      [side.repositoryId],
    );
    if (!token.ok) return false;
    const answer = await githubRequest({
      step: 'permission',
      method: 'GET',
      path: `/repos/${side.fullName}/collaborators/${encodeURIComponent(mapping.setBy.login)}/permission`,
      bearer: token.data,
    });
    if (!answer.ok) return false;
    const data = answer.data as { permission?: unknown; user?: { id?: unknown } | null } | null;
    // The id rules out another account that has since taken the setter's login.
    if (data?.permission !== 'admin' || data.user?.id !== mapping.setBy.id) return false;
  }
  return true;
}
