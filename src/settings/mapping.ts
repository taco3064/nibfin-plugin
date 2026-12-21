/*
 * The same-admin rule: both repositories of a mapping have the App installed, and the same admin
 * set it. `checkMapping` applies it when a mapping is saved; `mappingActive`, or `sideActive` for each
 * side, before one is used. `setterAdminToken` is the check of one repository, which also guards a
 * Sentry connection.
 */
import { githubRequest, installationTokenFor, type AppCredentials, type Failure } from '../github/app.ts';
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

/** A token for the side whose setter is still its admin, `inactive`, or the call that failed. */
export type SideCheck = { ok: true; token: string } | { ok: false; reason: 'inactive' } | Failure;

type Setter = { id: number; login: string };

/**
 * Whether `setBy` is still admin of the repository. `held` is a token already issued for it;
 * without it one is issued, limited to that repository.
 */
export async function adminStillFor(
  credentials: AppCredentials,
  { installationId, repositoryId, fullName }: RepositoryRef,
  setBy: Setter,
  held?: string,
): Promise<SideCheck> {
  let token = held;
  if (token === undefined) {
    const issued = await installationTokenFor(credentials, installationId, [repositoryId]);
    if (!issued.ok) return issued;
    token = issued.data;
  }
  const answer = await githubRequest({
    step: 'permission',
    method: 'GET',
    path: `/repos/${fullName}/collaborators/${encodeURIComponent(setBy.login)}/permission`,
    bearer: token,
  });
  if (!answer.ok) return answer;
  const data = answer.data as { permission?: unknown; user?: { id?: unknown } | null } | null;
  // The id rules out another account that has since taken the setter's login.
  if (data?.permission !== 'admin' || data.user?.id !== setBy.id) return { ok: false, reason: 'inactive' };
  return { ok: true, token };
}

/** Whether `setBy` is still admin of `repository`, asked with a token already issued for it. */
export function stillAdmin(
  credentials: AppCredentials,
  repository: RepositoryRef,
  setBy: Setter,
  token: string,
): Promise<SideCheck> {
  return adminStillFor(credentials, repository, setBy, token);
}

/**
 * `adminStillFor` for the owner of a function that is on by default: an account that was renamed or
 * deleted, which the permission read answers with 404, is no longer admin either.
 */
export async function ownerStillAdmin(
  credentials: AppCredentials,
  repository: RepositoryRef,
  owner: Setter,
  held?: string,
): Promise<SideCheck> {
  const checked = await adminStillFor(credentials, repository, owner, held);
  const gone = !checked.ok && checked.reason !== 'inactive' && checked.step === 'permission' && checked.status === 404;
  return gone ? { ok: false, reason: 'inactive' } : checked;
}

/**
 * Checks one side of a mapping: whether its setter is still admin of that repository. `held` is a
 * token already issued for that side; without it one is issued, limited to that repository.
 */
export function sideActive(
  credentials: AppCredentials,
  mapping: Mapping,
  side: 'source' | 'target',
  held?: string,
): Promise<SideCheck> {
  return adminStillFor(credentials, mapping[side], mapping.setBy, held);
}

/**
 * A token limited to `side` while `setBy` is still its admin, or null. GitHub sends no event for a
 * lost permission, so this is asked before acting on what the user set. Any failure gives null.
 */
export async function setterAdminToken(
  credentials: AppCredentials,
  side: RepositoryRef,
  setBy: Setter,
): Promise<string | null> {
  const checked = await adminStillFor(credentials, side, setBy);
  return checked.ok ? checked.token : null;
}

/**
 * Whether the mapping may be acted on now: its setter is still admin of both repositories, and a
 * token can still be issued for each. GitHub sends no event for a lost permission, so a function
 * checks this before it acts. Any failure counts as inactive.
 */
export async function mappingActive(env: Env, mapping: Mapping): Promise<boolean> {
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) return false;
  for (const side of ['source', 'target'] as const) {
    if (!(await sideActive({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, mapping, side)).ok) return false;
  }
  return true;
}
