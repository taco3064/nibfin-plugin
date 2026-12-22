/*
 * The routes that turn Dependency updates on, take it over and turn it off for a repository. Only
 * its admin may, checked live with the user's own token. Turning it on also checks the test gate.
 */
import type { Env } from '../index.ts';
import { installationTokenFor, readNibfinConfig } from '../github/app.ts';
import { Budget } from '../settings/budget.ts';
import { repositorySettings } from '../settings/index.ts';
import { log } from '../settings/log.ts';
import { putSection } from '../settings/store.ts';
import { gateOf, type GateMissing, type UpdatesSection } from '../settings/updates.ts';
import { message, redirect } from './page.ts';
import { connectionChange, connectionTarget, storeFailed } from './settings.ts';

const MISSING: Record<GateMissing, string> = {
  'verify-test':
    'A verification line with a test stage: .nibfin/settings.json on the default branch needs "verify" with a "test" stage, and not "waitForCi": true.',
  'filing': 'A workflow saved under Run filing in these settings.',
};

/** Turns the function on, or takes it over or re-checks it: the signed-in admin becomes its owner. */
export async function saveUpdates(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, form, installation, repository } = input;
  if (form.get('added') !== 'yes') {
    return message(400, 'Tick that the upgrade rules are in your project\'s Proposal before turning this on.');
  }
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    log('app-config-missing');
    return new Response('not configured', { status: 503 });
  }
  const budget = new Budget();
  // The token and the read of the settings file are set aside before the lists draw on the budget.
  budget.takeGithub(2);
  const target = await connectionTarget(input, budget, 'updates-setting-refused');
  if (target instanceof Response) return target;

  const token = await installationTokenFor({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, installation, [repository], { contents: 'read' });
  const config = token.ok ? await readNibfinConfig(token.data, target.fullName) : token;
  if (!config.ok) {
    log('updates-gate-unread', { installation, step: config.step, status: config.status });
    return message(502, 'GitHub could not be reached, try again.');
  }
  try {
    const [settings] = await repositorySettings(env, installation, [{ id: repository, fullName: target.fullName }], budget);
    const gate = gateOf(config.data, settings?.sections.filing);
    if ('missing' in gate) {
      log('updates-gate-missing', { installation, repositories: [repository] });
      const options = gate.missing.map((name) => MISSING[name]).join(' Or: ');
      return message(409, `Dependency updates needs an automated-test gate, and none is set. Add one of these. ${options}`);
    }
    const section: UpdatesSection = {
      setBy: { id: session.userId, login: session.login },
      setAt: new Date().toISOString(),
    };
    await putSection(installation, { objects, budget }, { id: repository, fullName: target.fullName }, 'updates', section);
  } catch {
    return storeFailed(installation);
  }
  log('updates-setting-saved', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

export async function removeUpdates(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, installation, repository } = input;
  const budget = new Budget();
  const target = await connectionTarget(input, budget, 'updates-setting-refused');
  if (target instanceof Response) return target;
  const section: UpdatesSection = {
    off: true,
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  try {
    await putSection(installation, { objects, budget }, { id: repository, fullName: target.fullName }, 'updates', section);
  } catch {
    return storeFailed(installation);
  }
  log('updates-setting-deleted', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}
