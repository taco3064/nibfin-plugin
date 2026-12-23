/*
 * Deletes what an uninstall or a repository removal leaves behind: the installation's own data, the
 * other half of its mappings in other installations, and the index entries of its Sentry
 * connections. Only the removed installation's object and the objects its own records name are
 * addressed. Sentry is not called.
 *
 * The plan reads only, and the local data goes last, so that after a crash or a failure a
 * redelivery plans again from what remains. Every delete can be repeated.
 */
import { Budget, MAX_REMOVAL_INSTALLATIONS } from './budget.ts';
import type { JobNamespace } from '../index.ts';
import { dropLanguageChecks } from '../languages/wake.ts';
import { dropUpgradeChecks } from '../upgrades/wake.ts';
import { dropSentryIndex } from '../sentry/installation.ts';
import { drop, finishRemoval, planRemoval, type ObjectNamespace, type Scope } from './store.ts';

/** `kept` counts the mappings elsewhere that now name another target and therefore stay. */
export type Removal = { outcome: 'deleted' | 'partial' | 'failed'; kept: number };

export async function removeData(
  objects: ObjectNamespace,
  installationId: number,
  scope: Scope,
  sentry?: ObjectNamespace,
  language?: JobNamespace,
  upgrade?: JobNamespace,
): Promise<Removal> {
  const store = { objects, budget: new Budget(0, MAX_REMOVAL_INSTALLATIONS + 2) };
  let kept = 0;
  try {
    const plan = await planRemoval(installationId, store, scope);
    const installations = Object.entries(plan.installations);
    const done: number[] = [];
    let failed = false;
    for (const [id, cleanup] of installations.slice(0, MAX_REMOVAL_INSTALLATIONS)) {
      try {
        kept += (await drop(Number(id), store, cleanup)).kept;
        done.push(Number(id));
      } catch {
        failed = true;
      }
    }
    // One cap covers the installation and Sentry installation objects together.
    const slots = Math.max(0, MAX_REMOVAL_INSTALLATIONS - installations.length);
    const unindexed: string[] = [];
    for (const sentryInstallation of plan.sentry.slice(0, slots)) {
      try {
        if (!sentry) throw new Error('the SENTRY_INSTALLATIONS binding is missing');
        await dropSentryIndex({ objects: sentry, budget: store.budget }, sentryInstallation, installationId);
        unindexed.push(sentryInstallation);
      } catch {
        failed = true;
      }
    }
    try {
      await dropLanguageChecks(language, installationId, scope);
      await dropUpgradeChecks(upgrade, installationId, scope);
    } catch {
      failed = true;
    }
    const remaining = await finishRemoval(installationId, store, scope, done, unindexed);
    if (failed) return { outcome: 'failed', kept };
    const cut = installations.length + plan.sentry.length > MAX_REMOVAL_INSTALLATIONS;
    return { outcome: remaining.kept || cut ? 'partial' : 'deleted', kept };
  } catch {
    return { outcome: 'failed', kept };
  }
}
