/*
 * How the rest of the Worker reaches the job that checks an installation's repositories for
 * Language version upgrades: one object call to ask for a check, one to drop what a removal leaves.
 * Without the binding they do nothing, so a deployment or a test without it keeps working.
 */
import type { Env, JobNamespace } from '../index.ts';
import type { CheckRepository } from '../languages/wake.ts';
import type { Scope } from '../settings/store.ts';

const jobFor = (jobs: JobNamespace, installationId: number) => jobs.get(jobs.idFromName(`upgrade:${installationId}`));

async function send(jobs: JobNamespace, installationId: number, path: string, body: unknown): Promise<void> {
  const answer = await jobFor(jobs, installationId).fetch(new Request(`https://upgrade-job/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  if (!answer.ok) throw new Error('the upgrade job failed');
}

/**
 * Asks for a check of each repository. An empty list asks the job to try its pending checks again.
 * Throws when the job cannot be reached, so that the caller can fail the delivery or the save.
 */
export async function wakeUpgradeCheck(env: Env, installationId: number, repositories: CheckRepository[]): Promise<void> {
  if (env.UPGRADE_JOB) await send(env.UPGRADE_JOB, installationId, 'wake', { installationId, repositories });
}

/** Deletes the queued and pending checks of the repositories in scope. Throws when the job cannot be reached. */
export async function dropUpgradeChecks(jobs: JobNamespace | undefined, installationId: number, scope: Scope): Promise<void> {
  if (jobs) await send(jobs, installationId, 'drop', { repositories: scope, installationId });
}
