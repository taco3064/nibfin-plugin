/*
 * Answers a `code_scanning_alert` webhook, whose signature is already verified. The alert is
 * stored and its job woken in the background.
 */
import { codeqlDelivery } from '../alerts/codeql.ts';
import { receiveAlert } from '../alerts/receive.ts';
import type { Context, Env } from '../index.ts';

type Ids = { installation?: { id?: unknown }; repository?: { id?: unknown } } | null;

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export function codeScanningAlert(payload: unknown, delivery: string | null, env: Env, ctx: Context): Response {
  const alert = codeqlDelivery(payload);
  const installationId = (payload as Ids)?.installation?.id;
  const repositoryId = (payload as Ids)?.repository?.id;
  if (alert.kind === 'ignore' || !isPositive(installationId) || !isPositive(repositoryId)) return new Response('ignored');
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, INSTALLATIONS: installations, ALERT_JOB: jobs } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !installations || !jobs) {
    console.log(JSON.stringify({ reason: 'app-config-missing', delivery, installation: installationId, repository: repositoryId }));
    return new Response('dropped');
  }
  const input = { function: 'codeql' as const, installationId, repositoryId };
  ctx.waitUntil(receiveAlert({ installations, jobs }, input, alert, delivery));
  return new Response('accepted', { status: 202 });
}
