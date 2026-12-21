/*
 * Records who installed the App (`installation` `created`) or added repositories to it
 * (`installation_repositories` `added`), as the owner of the functions that are on by default.
 * The signature of the payload is already verified. No GitHub call is made.
 */
import type { Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { userOf, type Owner } from '../settings/defaults.ts';
import { log } from '../settings/log.ts';
import { recordOwner } from '../settings/store.ts';

type Payload = {
  action?: unknown;
  installation?: { id?: unknown };
  repositories_added?: unknown;
  sender?: unknown;
};

/** What to record; `repositories` is null for the installer. */
export type Installed = { installation: number; owner: Owner; repositories: number[] | null };

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Null for any other event, and for one whose sender is not a user or that names no repository. */
export function installed(name: string | null, payload: unknown): Installed | null {
  const { action, installation: named, repositories_added: added, sender } = (payload ?? {}) as Payload;
  const installation = named?.id;
  const owner = userOf(sender);
  if (!isPositive(installation) || !owner) return null;
  if (name === 'installation' && action === 'created') return { installation, owner, repositories: null };
  if (name !== 'installation_repositories' || action !== 'added' || !Array.isArray(added)) return null;
  const repositories = added.map((repository) => repository?.id).filter(isPositive);
  return repositories.length ? { installation, owner, repositories } : null;
}

/**
 * Writes the record before answering, so that a failed delivery shows as failed in the App's
 * settings and can be redelivered.
 */
export async function recordInstalled(
  { installation, owner, repositories }: Installed,
  delivery: string | null,
  env: Env,
): Promise<Response> {
  const details = { delivery, installation, ...(repositories ? { repositories } : {}) };
  if (!env.INSTALLATIONS) {
    log('app-config-missing', details);
    return new Response('not configured', { status: 500 });
  }
  try {
    await recordOwner(installation, { objects: env.INSTALLATIONS, budget: new Budget(0, 1) }, owner, repositories);
  } catch {
    log('installation-owner-record-failed', details);
    return new Response('not recorded', { status: 500 });
  }
  log('installation-owner-recorded', details);
  return new Response('recorded');
}
