/*
 * The route that chooses automatic Language version upgrades for a repository (Proposal R13.30 and
 * R13.33). Only its admin may, checked live with the user's own token. The admin confirms that the
 * upgrade rules are in the project's Proposal, and the repository needs the test gate, as for
 * Dependency updates. Notify and off use the routes of the other alert functions.
 */
import type { Env } from '../index.ts';
import { Budget } from '../settings/budget.ts';
import { log } from '../settings/log.ts';
import { putSection } from '../settings/store.ts';
import type { UpgradeSection } from '../upgrades/mode.ts';
import { wakeUpgradeCheck } from '../upgrades/wake.ts';
import { message, redirect } from './page.ts';
import { connectionChange, connectionTarget, storeFailed } from './settings.ts';
import { appConfig, checkGate } from './updates-settings.ts';

/** Chooses automatic upgrades, or takes the choice over: the signed-in admin becomes the owner. */
export async function saveUpgradeAuto(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, form, installation, repository } = input;
  if (form.get('added') !== 'yes') {
    return message(400, 'Tick that the upgrade rules are in your project\'s Proposal before choosing automatic upgrades.');
  }
  const app = appConfig(env);
  if (app instanceof Response) return app;
  const budget = new Budget();
  // The token and the read of the settings file are set aside before the lists draw on the budget.
  budget.takeGithub(2);
  const target = await connectionTarget(input, budget, 'upgrade-auto-refused');
  if (target instanceof Response) return target;
  try {
    const checked = await checkGate(input, env, app, budget, target.fullName, {
      lead: 'Automatic language upgrades need an automated-test gate, and none is set. Add one of these.',
      prefix: 'upgrade-auto',
    });
    if (checked instanceof Response) return checked;
    const section: UpgradeSection = {
      setBy: { id: session.userId, login: session.login },
      setAt: new Date().toISOString(),
      auto: true,
    };
    const repositories = [{ id: repository, fullName: target.fullName }];
    await putSection(installation, { objects, budget }, repositories[0] as { id: number; fullName: string }, 'language-upgrade', section);
    // The check finds the targets already raised recorded, and raises nothing again.
    await wakeUpgradeCheck(env, installation, repositories);
  } catch {
    return storeFailed(installation);
  }
  log('upgrade-auto-saved', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}
