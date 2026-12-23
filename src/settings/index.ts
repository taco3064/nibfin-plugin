/*
 * The settings a function reads for a repository of an installation: what was saved on the settings
 * page, and for the functions that are on by default, what `defaults.ts` resolves.
 */
import type { Env } from '../index.ts';
import { Budget } from './budget.ts';
import { DEFAULT_FUNCTIONS, functionState, type DefaultFunction, type FunctionState, type Owner } from './defaults.ts';
import { getRepositories, type FunctionName, type Mapping } from './store.ts';
import { updatesState, type UpdatesState } from './updates.ts';

export type RepositorySettings = {
  id: number;
  fullName: string;
  /** The saved value of each function that has one. */
  sections: Partial<Record<FunctionName, unknown>>;
  mappings: Mapping[];
  /** Whether each function that is on by default is on, and for whom. */
  functions: Record<DefaultFunction, FunctionState>;
  /** Dependency updates: whether it is on, its owner, and whether it is paused or stopped. */
  updates: UpdatesState;
};

/**
 * The settings of the repositories, read with one object call. `account` is the owner of the
 * repositories when a person; a repository that carries its own `account` uses that one. Throws when the object fails.
 */
export async function repositorySettings(
  env: Env,
  installationId: number,
  repositories: { id: number; fullName: string; account?: Owner | null }[],
  budget: Budget = new Budget(),
  account: Owner | null = null,
): Promise<RepositorySettings[]> {
  if (!env.INSTALLATIONS) throw new Error('the INSTALLATIONS binding is missing');
  const stored = await getRepositories(
    installationId,
    { objects: env.INSTALLATIONS, budget },
    repositories.map((repository) => repository.id),
  );
  return repositories.map(({ id, fullName, ...own }) => ({
    id,
    fullName,
    sections: stored.repositories[id]?.sections ?? {},
    mappings: stored.mappings.filter((mapping) => mapping.source.repositoryId === id),
    functions: Object.fromEntries(DEFAULT_FUNCTIONS.map((name) =>
      [name, functionState(name, stored, id, 'account' in own ? own.account ?? null : account)])) as RepositorySettings['functions'],
    updates: updatesState(stored.repositories[id]?.sections.updates, stored.pauses[id]?.updates),
  }));
}
