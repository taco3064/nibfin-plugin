/*
 * How a gated pass on a default branch reaches the job that files Dependency updates: one settings
 * read and, when the function is on, one object call to wake the repository's job. Without the
 * bindings it does nothing, so a deployment or a test without them keeps working.
 */
import type { Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { repositorySettings } from '../settings/index.ts';

/** A gated pass: the repository, and `verify` or `run:<path of the Run filing workflow>`. */
export type UpdatesCandidate = { installationId: number; repositoryId: number; fullName: string; trigger: string };

function log(reason: string, { installationId, repositoryId }: UpdatesCandidate): void {
  console.log(JSON.stringify({ reason, installation: installationId, repository: repositoryId }));
}

/**
 * Wakes the repository's job. A run only counts when it is of the saved Run filing workflow, or when
 * none is saved, so that a repository that lost its gate is found. A failure is logged, and the
 * next gated pass wakes the job again.
 */
export async function wakeUpdates(env: Env, candidate: UpdatesCandidate): Promise<void> {
  const jobs = env.UPDATES_JOB;
  if (!jobs || !env.INSTALLATIONS) return;
  const { installationId, repositoryId, fullName, trigger } = candidate;
  try {
    const [settings] = await repositorySettings(env, installationId, [{ id: repositoryId, fullName }], new Budget(0, 1));
    if (settings?.updates.state !== 'on') return;
    if (trigger.startsWith('run:')) {
      const saved = (settings.sections.filing as { workflow?: unknown } | undefined)?.workflow;
      const named = typeof saved === 'string' && saved !== '';
      if (named && `run:${saved}` !== trigger) return;
    }
  } catch {
    return log('updates-settings-unreadable', candidate);
  }
  try {
    const stub = jobs.get(jobs.idFromName(`updates:${installationId}:${repositoryId}`));
    const answer = await stub.fetch(new Request('https://updates-job/wake', { method: 'POST', body: JSON.stringify(candidate) }));
    if (!answer.ok) log('updates-trigger-unreachable', candidate);
  } catch {
    log('updates-trigger-unreachable', candidate);
  }
}
