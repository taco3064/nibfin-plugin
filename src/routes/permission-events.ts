/*
 * The `installation` event with the action `new_permissions_accepted`: the installation accepted
 * the permissions the App asked for, which may be what an alert function needs to read the alerts
 * that are open. The signature of the payload is already verified. No GitHub call is made.
 */
import type { Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { log } from '../settings/log.ts';
import { permissionsAccepted } from '../settings/store.ts';
import { checkable } from './installation-events.ts';

type Payload = { action?: unknown; installation?: { id?: unknown }; repositories?: unknown };

/** The repositories the event names that can be read; the others are read at their next event. */
export type Accepted = { installation: number; repositories: { id: number; fullName: string }[] };

/** Null for any other event. */
export function accepted(name: string | null, payload: unknown): Accepted | null {
  const { action, installation, repositories } = (payload ?? {}) as Payload;
  const id = installation?.id;
  if (name !== 'installation' || action !== 'new_permissions_accepted' || !Number.isSafeInteger(id) || (id as number) <= 0) return null;
  return { installation: id as number, repositories: checkable(repositories).checks };
}

/** Makes the reads due before answering, so that a failed delivery shows as failed and can be redelivered. */
export async function recordAccepted({ installation, repositories }: Accepted, delivery: string | null, env: Env): Promise<Response> {
  const details = { delivery, installation };
  if (!env.INSTALLATIONS) {
    log('app-config-missing', details);
    return new Response('not configured', { status: 500 });
  }
  try {
    await permissionsAccepted(installation, { objects: env.INSTALLATIONS, budget: new Budget(0, 1) }, repositories);
  } catch {
    log('alert-scan-unqueued', details);
    return new Response('not queued', { status: 500 });
  }
  return new Response('recorded');
}
