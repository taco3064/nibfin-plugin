/*
 * The pending reads of open alerts. Every signed event of a repository pokes it once the answer is
 * decided: when the read of a function is due for the repository, because an earlier one failed or
 * could not run yet and an hour has passed, or because it never ran, its job is woken. Nothing is
 * kept here and nothing waits on a timer: the repository's own events drive the retries.
 */
import type { Context, Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { userOf } from '../settings/defaults.ts';
import { dueAlertScans } from '../settings/store.ts';
import { fields, positive } from './payload.ts';
import type { AlertJobInput } from './job.ts';

const unreachable = (reason: 'alert-scan-unreadable' | 'alert-scan-unwoken', installation: number, repository: number) =>
  console.log(JSON.stringify({ reason, installation, repository }));

/**
 * Wakes the job of each alert function whose read is due for the repository the payload names. A
 * failure is logged and dropped, since no record changed and the next event tries again. Without
 * the bindings, or for a payload that names no installation and repository, it does nothing.
 */
export function pokeAlertScans(env: Env, ctx: Context, payload: unknown): void {
  const { INSTALLATIONS: installations, ALERT_JOB: jobs } = env;
  const installation = fields(fields(payload).installation).id;
  const { id: repository, full_name: named, owner } = fields(fields(payload).repository);
  if (!installations || !jobs || !positive(installation) || !positive(repository)) return;
  ctx.waitUntil((async () => {
    let found;
    try {
      found = await dueAlertScans(installation, { objects: installations, budget: new Budget(0, 1) }, repository, userOf(owner));
    } catch {
      return unreachable('alert-scan-unreadable', installation, repository);
    }
    const fullName = typeof named === 'string' ? named : found.fullName;
    for (const name of found.due) {
      const input: AlertJobInput = { function: name, installationId: installation, repositoryId: repository, ...(fullName ? { fullName } : {}), account: userOf(owner) };
      try {
        const answer = await jobs.get(jobs.idFromName(`${name}#${installation}#${repository}`))
          .fetch(new Request('https://alert-job/', { method: 'POST', body: JSON.stringify(input) }));
        if (!answer.ok) unreachable('alert-scan-unwoken', installation, repository);
      } catch {
        unreachable('alert-scan-unwoken', installation, repository);
      }
    }
  })());
}
