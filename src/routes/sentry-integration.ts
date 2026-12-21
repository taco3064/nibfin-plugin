/*
 * The one webhook address of Plus's Sentry public integration (Proposal R13.6). Deliveries are
 * signed with the integration's client secret, and nothing is parsed or read before the signature
 * verifies. Sentry's installation id leads to the App installation, and the error's project to the
 * repository an admin chose for it.
 */
import type { Context, Env } from '../index.ts';
import { isInstallationId, sentryApp } from '../sentry/integration.ts';
import { dropSentryIndex, getSentryIndex } from '../sentry/installation.ts';
import { digits, isRecord } from '../sentry/payload.ts';
import { Budget } from '../settings/budget.ts';
import { log as settingsLog } from '../settings/log.ts';
import { removeSentryAuth, sentryTarget, sentryToken, type ObjectNamespace } from '../settings/store.ts';
import type { PublicConnection } from '../sentry/connection.ts';
import type { VerifyConfig } from '../sentry/verify.ts';
import { deliveryOf, fileFromConnection, issueOf, log, payloadOf, signedBy, type Received } from './sentry.ts';

type Objects = { installations: ObjectNamespace; index: ObjectNamespace };

/** The index lookup and the repository read. */
const DELIVERY_OBJECT_CALLS = 2;
/** The index lookup, the connection's removal and the index entry's. */
const UNINSTALL_OBJECT_CALLS = 3;

/** Removes the connection with its project choices, then the index entry, before answering. */
async function uninstalled(sentryInstallation: string, { installations, index }: Objects): Promise<Response> {
  const budget = new Budget(0, UNINSTALL_OBJECT_CALLS);
  let installation: number | null = null;
  try {
    installation = await getSentryIndex({ objects: index, budget }, sentryInstallation);
    if (installation === null) return new Response('ignored');
    await removeSentryAuth(installation, { objects: installations, budget }, sentryInstallation);
    await dropSentryIndex({ objects: index, budget }, sentryInstallation, installation);
  } catch {
    settingsLog('sentry-uninstall-failed', installation === null ? {} : { installation });
    return new Response('unavailable', { status: 503 });
  }
  settingsLog('sentry-uninstalled', { installation });
  return new Response('removed');
}

/** How to check an error of the connection, asking its object for a token only when one is needed. */
function verificationOf(
  objects: ObjectNamespace,
  installation: number,
  { sentryInstallation, organization, region, verification }: PublicConnection,
): VerifyConfig | undefined {
  if (!verification) return undefined;
  const token = async (rejected: string | null) => {
    const store = { objects, budget: new Budget(0, 1) };
    const held = await sentryToken(installation, store, sentryInstallation, null, rejected);
    if (held.state !== 'ok') throw new Error('sentry api: no token');
    return held.token;
  };
  return { ...verification, token, organization, region };
}

async function errorReported(
  request: Request,
  payload: Record<string, unknown>,
  sentryInstallation: string,
  env: Env,
  ctx: Context,
  objects: Objects,
  receivedAt: number,
): Promise<Response> {
  const found = issueOf(payload);
  if (found instanceof Response) return found;
  const project = isRecord(found.issue.project) ? digits(found.issue.project.id, 20) : null;
  if (project === null) return new Response('ignored');

  const budget = new Budget(0, DELIVERY_OBJECT_CALLS);
  let installation: number | null;
  let target;
  try {
    installation = await getSentryIndex({ objects: objects.index, budget }, sentryInstallation);
    if (installation === null) return new Response('ignored');
    target = await sentryTarget(installation, { objects: objects.installations, budget }, sentryInstallation, project);
  } catch {
    log({ reason: 'sentry-store-failed', requestId: null });
    return new Response('unavailable', { status: 503 });
  }
  if (!target) return new Response('ignored');

  const delivery = deliveryOf(request, found);
  if (delivery instanceof Response) return delivery;
  const { repositoryId: repository, fullName, connection } = target;
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    const { requestId, issue } = delivery;
    log({ reason: 'app-config-missing', requestId, shortId: issue.shortId, installation, repository });
    return new Response('dropped');
  }
  const received: Received = { ...delivery, receivedAt };
  ctx.waitUntil(fileFromConnection(
    { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY },
    { fullName, setBy: connection.setBy, verification: verificationOf(objects.installations, installation, connection) },
    { installation, repository },
    received,
  ));
  return new Response('accepted');
}

export async function sentryIntegration(request: Request, env: Env, ctx: Context): Promise<Response> {
  const receivedAt = Date.now();
  const app = sentryApp(env);
  const { INSTALLATIONS: installations, SENTRY_INSTALLATIONS: index } = env;
  if (!app || !installations || !index) return new Response('not configured', { status: 503 });
  const raw = await request.arrayBuffer();
  if (!await signedBy(request, app.clientSecret, raw)) return new Response('invalid signature', { status: 401 });
  const payload = payloadOf(raw);
  if (payload instanceof Response) return payload;

  const resource = request.headers.get('Sentry-Hook-Resource');
  // A new installation is connected by the browser's redirect, so its delivery, which carries a
  // code, is ignored.
  const removal = resource === 'installation' && payload.action === 'deleted';
  if (!removal && resource !== 'issue') return new Response('ignored');
  const sentryInstallation = isRecord(payload.installation) ? payload.installation.uuid : undefined;
  if (!isInstallationId(sentryInstallation)) return new Response('invalid body', { status: 400 });
  const objects = { installations, index };
  if (removal) return uninstalled(sentryInstallation, objects);
  return errorReported(request, payload, sentryInstallation, env, ctx, objects, receivedAt);
}
