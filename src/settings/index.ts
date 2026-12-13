/*
 * The settings a function reads for a repository of an installation: what was saved on the settings
 * page, and nothing else.
 */
import type { Env } from '../index.ts';
import { Budget } from './budget.ts';
import { getRepositories, type FunctionName, type Mapping } from './store.ts';

export type RepositorySettings = {
  id: number;
  fullName: string;
  /** The saved value of each function that has one. */
  sections: Partial<Record<FunctionName, unknown>>;
  mappings: Mapping[];
};

/** The settings of the repositories, read with one object call. Throws when the object fails. */
export async function repositorySettings(
  env: Env,
  installationId: number,
  repositories: { id: number; fullName: string }[],
  budget: Budget = new Budget(),
): Promise<RepositorySettings[]> {
  if (!env.INSTALLATIONS) throw new Error('the INSTALLATIONS binding is missing');
  const stored = await getRepositories(
    installationId,
    { objects: env.INSTALLATIONS, budget },
    repositories.map((repository) => repository.id),
  );
  return repositories.map(({ id, fullName }) => ({
    id,
    fullName,
    sections: stored.repositories[id]?.sections ?? {},
    mappings: stored.mappings.filter((mapping) => mapping.source.repositoryId === id),
  }));
}
