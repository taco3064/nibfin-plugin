/*
 * Records who installed the App (`installation` `created`) or added repositories to it
 * (`installation_repositories` `added`), as the owner of the functions that are on by default.
 * The signature of the payload is already verified. No GitHub call is made. Each repository the
 * event names is also queued for its first check for Language security updates, and its open
 * CodeQL and Dependabot alerts are made due for reading.
 */
import type { Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { userOf, type Owner } from '../settings/defaults.ts';
import { log } from '../settings/log.ts';
import { wakeLanguageCheck, type CheckRepository } from '../languages/wake.ts';
import { wakeUpgradeCheck } from '../upgrades/wake.ts';
import { recordOwner, startAlertScans } from '../settings/store.ts';

type Payload = {
  action?: unknown;
  installation?: { id?: unknown };
  repositories?: unknown;
  repositories_added?: unknown;
  sender?: unknown;
};

/**
 * What to record; `repositories` is null for the installer. `checks` are the repositories the event
 * names that can be checked, and `skipped` counts those it names without a usable id and name.
 */
export type Installed = {
  installation: number;
  owner: Owner;
  repositories: number[] | null;
  checks: CheckRepository[];
  skipped: number;
};

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The repositories of an event that have a positive id and an owner/repo name. */
export function checkable(list: unknown): { checks: CheckRepository[]; skipped: number } {
  const items = Array.isArray(list) ? list as { id?: unknown; full_name?: unknown }[] : [];
  const checks = items.flatMap((item) => (isPositive(item?.id) && typeof item.full_name === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(item.full_name)
    ? [{ id: item.id, fullName: item.full_name }]
    : []));
  return { checks, skipped: items.length - checks.length };
}

/** Null for any other event, and for one whose sender is not a user or that names no repository. */
export function installed(name: string | null, payload: unknown): Installed | null {
  const { action, installation: named, repositories: created, repositories_added: added, sender } = (payload ?? {}) as Payload;
  const installation = named?.id;
  const owner = userOf(sender);
  if (!isPositive(installation) || !owner) return null;
  if (name === 'installation' && action === 'created') return { installation, owner, repositories: null, ...checkable(created) };
  if (name !== 'installation_repositories' || action !== 'added' || !Array.isArray(added)) return null;
  const repositories = added.map((repository) => repository?.id).filter(isPositive);
  return repositories.length ? { installation, owner, repositories, ...checkable(added) } : null;
}

/**
 * Writes the record before answering, so that a failed delivery shows as failed in the App's
 * settings and can be redelivered.
 */
export async function recordInstalled(
  { installation, owner, repositories, checks, skipped }: Installed,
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
  if (checks.length) {
    try {
      await startAlertScans(installation, { objects: env.INSTALLATIONS, budget: new Budget(0, 1) }, checks);
    } catch {
      log('alert-scan-unqueued', details);
      return new Response('not queued', { status: 500 });
    }
  }
  if (skipped) log('language-check-skipped', { ...details, skipped });
  try {
    await wakeLanguageCheck(env, installation, checks);
  } catch {
    log('language-check-unqueued', details);
    return new Response('not queued', { status: 500 });
  }
  try {
    await wakeUpgradeCheck(env, installation, checks);
  } catch {
    log('upgrade-check-unqueued', details);
    return new Response('not queued', { status: 500 });
  }
  log('installation-owner-recorded', details);
  return new Response('recorded');
}
