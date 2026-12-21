/*
 * What Plus does with a delivery of an alert, for any alert function: it stores or dismisses the
 * alert in the installation's object and wakes the repository's job. No GitHub call is made.
 */
import type { JobNamespace } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { dismissAlert, raiseAlert, type ObjectNamespace } from '../settings/store.ts';
import type { AlertJobInput } from './job.ts';
import type { AlertDelivery } from './types.ts';

type Namespaces = { installations: ObjectNamespace; jobs: JobNamespace };

/**
 * A failure is logged and the delivery dropped. A redelivery hands the alert over again, and so
 * does the wake of the repository's next alert.
 */
export async function receiveAlert(
  { installations, jobs }: Namespaces,
  input: AlertJobInput,
  delivery: Exclude<AlertDelivery, { kind: 'ignore' }>,
  id: string | null,
): Promise<void> {
  const { installationId, repositoryId } = input;
  const log = (reason: 'alert-store-failed' | 'alert-job-unreachable') => console.log(JSON.stringify(
    { reason, function: input.function, delivery: id, installation: installationId, repository: repositoryId },
  ));
  const store = { objects: installations, budget: new Budget(0, 1) };
  try {
    if (delivery.kind === 'dismiss') {
      await dismissAlert(installationId, store, input, delivery.number);
      return;
    }
    if (await raiseAlert(installationId, store, input, delivery.alert, delivery.reopened) !== 'waiting') return;
  } catch {
    return log('alert-store-failed');
  }
  try {
    const stub = jobs.get(jobs.idFromName(`${input.function}#${installationId}#${repositoryId}`));
    const answer = await stub.fetch(new Request('https://alert-job/', { method: 'POST', body: JSON.stringify(input) }));
    if (!answer.ok) log('alert-job-unreachable');
  } catch {
    log('alert-job-unreachable');
  }
}
