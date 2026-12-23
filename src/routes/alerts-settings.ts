/*
 * The routes that turn an alert function, Language security updates or Language version upgrades on and off for a repository. Only its admin may, checked
 * live with the user's own token.
 */
import type { Env } from '../index.ts';
import { wakeLanguageCheck } from '../languages/wake.ts';
import { wakeUpgradeCheck } from '../upgrades/wake.ts';
import { Budget } from '../settings/budget.ts';
import { log } from '../settings/log.ts';
import { ALERT_FUNCTIONS, LANGUAGE_FUNCTION, UPGRADE_FUNCTION, putSection, turnOff, type AlertSection } from '../settings/store.ts';
import { message, redirect } from './page.ts';
import { connectionChange, connectionTarget, storeFailed } from './settings.ts';

/** The checks both changes start with, and the function the form names. */
async function alertChange(request: Request, env: Env) {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const name = [...ALERT_FUNCTIONS, LANGUAGE_FUNCTION, UPGRADE_FUNCTION].find((known) => known === input.form.get('function'));
  if (!name) return message(400, 'The form is incomplete.');
  const budget = new Budget();
  const target = await connectionTarget(input, budget, 'alerts-setting-refused');
  if (target instanceof Response) return target;
  return { ...input, name, budget, target };
}

/** Turns the function on, or takes it over: the signed-in admin becomes its owner. */
export async function saveAlerts(request: Request, env: Env): Promise<Response> {
  const input = await alertChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, installation, repository, name, budget, target } = input;
  const section: AlertSection = {
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  try {
    await putSection(installation, { objects, budget }, { id: repository, fullName: target.fullName }, name, section);
    // An alert function that is saved on reads the alerts already open, started by the save itself.
    // Language security updates start to apply here too, and are checked once against the current data.
    if (name === LANGUAGE_FUNCTION) await wakeLanguageCheck(env, installation, [{ id: repository, fullName: target.fullName }]);
    // Language version upgrades are checked the same way.
    if (name === UPGRADE_FUNCTION) await wakeUpgradeCheck(env, installation, [{ id: repository, fullName: target.fullName }]);
  } catch {
    return storeFailed(installation);
  }
  log('alerts-setting-saved', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

export async function removeAlerts(request: Request, env: Env): Promise<Response> {
  const input = await alertChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, installation, repository, name, budget, target } = input;
  try {
    const setBy = { id: session.userId, login: session.login };
    await turnOff(installation, { objects, budget }, { id: repository, fullName: target.fullName }, name, setBy);
  } catch {
    return storeFailed(installation);
  }
  log('alerts-setting-deleted', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}
