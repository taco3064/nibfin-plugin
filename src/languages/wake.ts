/*
 * How the rest of the Worker reaches the job that checks an installation's repositories for
 * Language security updates: one object call to ask for a check, one to drop what a removal leaves.
 * Without the binding they do nothing, so a deployment or a test without it keeps working.
 */
import type { Env, JobNamespace } from '../index.ts';
import type { Owner } from '../settings/defaults.ts';
import type { Scope } from '../settings/store.ts';

/** A repository to check; `account` is its owner when a person, who owns the function when nothing is recorded or saved. */
export type CheckRepository = { id: number; fullName: string; account?: Owner | null };

const jobFor = (jobs: JobNamespace, installationId: number) => jobs.get(jobs.idFromName(`language:${installationId}`));

async function send(jobs: JobNamespace, installationId: number, path: string, body: unknown): Promise<void> {
  const answer = await jobFor(jobs, installationId).fetch(new Request(`https://language-job/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  if (!answer.ok) throw new Error('the language job failed');
}

/**
 * Asks for a check of each repository. An empty list asks the job to try its pending checks again.
 * Throws when the job cannot be reached, so that the caller can fail the delivery or the save.
 */
export async function wakeLanguageCheck(env: Env, installationId: number, repositories: CheckRepository[]): Promise<void> {
  if (env.LANGUAGE_JOB) await send(env.LANGUAGE_JOB, installationId, 'wake', { installationId, repositories });
}

/** Deletes the queued and pending checks of the repositories in scope. Throws when the job cannot be reached. */
export async function dropLanguageChecks(jobs: JobNamespace | undefined, installationId: number, scope: Scope): Promise<void> {
  if (jobs) await send(jobs, installationId, 'drop', { repositories: scope, installationId });
}
