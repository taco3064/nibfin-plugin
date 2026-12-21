/*
 * Answers a webhook of an alert function, `code_scanning_alert` or `dependabot_alert`, whose
 * signature is already verified. The alert is stored and its job woken in the background.
 */
import { receiveAlert } from '../alerts/receive.ts';
import type { AlertDelivery } from '../alerts/types.ts';
import type { Context, Env } from '../index.ts';
import type { AlertFunction } from '../settings/store.ts';

type Ids = { installation?: { id?: unknown }; repository?: { id?: unknown } } | null;

/** The function an event belongs to, and what its parser made of the payload. */
type AlertEvent = { function: AlertFunction; alert: AlertDelivery };

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export function alertEvent(
  { function: name, alert }: AlertEvent,
  payload: unknown,
  delivery: string | null,
  env: Env,
  ctx: Context,
): Response {
  const installationId = (payload as Ids)?.installation?.id;
  const repositoryId = (payload as Ids)?.repository?.id;
  if (alert.kind === 'ignore' || !isPositive(installationId) || !isPositive(repositoryId)) return new Response('ignored');
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, INSTALLATIONS: installations, ALERT_JOB: jobs } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !installations || !jobs) {
    console.log(JSON.stringify({ reason: 'app-config-missing', delivery, installation: installationId, repository: repositoryId }));
    return new Response('dropped');
  }
  const input = { function: name, installationId, repositoryId };
  ctx.waitUntil(receiveAlert({ installations, jobs }, input, alert, delivery));
  return new Response('accepted', { status: 202 });
}
