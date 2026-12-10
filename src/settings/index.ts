/*
 * The settings a function reads for a repository of an installation: what was saved, and for a
 * section nothing was saved for, what the Worker's variables say about the operator's repositories.
 */
import { E2E_WORKFLOW_PATH } from '../filing/e2e-run.ts';
import type { Env } from '../index.ts';
import { Budget } from './budget.ts';
import { FUNCTIONS, getRepositories, type FunctionName, type Mapping } from './store.ts';

export type Section = { value: unknown; source: 'stored' | 'variables' };

export type RepositorySettings = {
  id: number;
  fullName: string;
  sections: Partial<Record<FunctionName, Section>>;
  mappings: Mapping[];
};

/**
 * What the variables set for `fullName`, matching names regardless of case. A repository belongs
 * to at most one installation of the App, so its name identifies the operator's installation.
 */
export function legacySections(env: Env, fullName: string): Partial<Record<FunctionName, unknown>> {
  const name = fullName.toLowerCase();
  const is = (variable: string | undefined) => variable?.trim().toLowerCase() === name;
  const sections: Partial<Record<FunctionName, unknown>> = {};
  if (env.RETEST_TARGET && env.RETEST_SOURCES?.split(',').some(is)) sections.retest = { target: env.RETEST_TARGET };
  if (is(env.FILING_REPOSITORY)) sections.filing = { workflow: E2E_WORKFLOW_PATH, mode: env.PLUS_FILING, format: 1 };
  if (is(env.PROPOSAL_REPOSITORY)) sections.notion = { pageId: env.NOTION_PAGE_ID, assignee: env.PROPOSAL_ASSIGNEE };
  if (is(env.SENTRY_TARGET)) sections.sentry = { projectSlug: env.SENTRY_PROJECT_SLUG };
  return sections;
}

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
  return repositories.map(({ id, fullName }) => {
    const saved = stored.repositories[id]?.sections ?? {};
    const legacy = legacySections(env, fullName);
    const sections: RepositorySettings['sections'] = {};
    for (const name of FUNCTIONS) {
      if (saved[name] !== undefined) sections[name] = { value: saved[name], source: 'stored' };
      else if (legacy[name] !== undefined) sections[name] = { value: legacy[name], source: 'variables' };
    }
    return { id, fullName, sections, mappings: stored.mappings.filter((mapping) => mapping.source.repositoryId === id) };
  });
}
