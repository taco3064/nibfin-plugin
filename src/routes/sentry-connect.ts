/*
 * Connecting a Sentry organization through Plus's public integration (Proposal R13.6, R13.9): the
 * redirect to Sentry's install page, Sentry's redirect back, choosing the project that files into a
 * repository, and removing a connection. Only an admin of the repository may connect or choose,
 * checked live each time, and only the user who connected an organization may choose its projects.
 */
import { createElement } from 'react';
import { installationTokenFor, type AppCredentials } from '../github/app.ts';
import type { Env } from '../index.ts';
import { SentryApiError, sentryGet, type Host } from '../sentry/api.ts';
import { isSlug, parseVerification, type PublicConnection, type Region } from '../sentry/connection.ts';
import {
  exchangeSentryCode,
  finishInstallation,
  installUrl,
  isInstallationId,
  sentryApp,
  type SentryApp,
} from '../sentry/integration.ts';
import { dropSentryIndex, putSentryIndex } from '../sentry/installation.ts';
import { digits, isRecord } from '../sentry/payload.ts';
import {
  openSession,
  openState,
  randomState,
  readCookie,
  SESSION_COOKIE,
  setCookie,
  signState,
  type Session,
} from '../session/cookie.ts';
import { Budget } from '../settings/budget.ts';
import { log } from '../settings/log.ts';
import { userInstallations } from '../settings/reach.ts';
import {
  deleteSection,
  putSentryAuth,
  removeSentryAuth,
  saveSentryProject,
  sentryToken,
  type ObjectNamespace,
  type RepositoryRef,
} from '../settings/store.ts';
import { SentryProjectPage } from '../ui/pages/sentry-project.tsx';
import { SignInPage } from '../ui/pages/sign-in.tsx';
import { client, message, page, redirect, sameOrigin } from './page.ts';
import { connectionChange, connectionTarget, storeFailed } from './settings.ts';

export const SENTRY_STATE_COOKIE = '__Host-plus-sentry-state';
/** Installing in Sentry may take longer than signing in does. */
const CONNECT_SECONDS = 1800;
/*
 * With the object and Sentry calls below, a route makes at most 8 × 4 + 4 + 5 = 41 of the 50
 * subrequests a Workers Free invocation may make.
 */
const GITHUB_CALLS = 8;
const OBJECT_CALLS = 4;
/** The attempts of one Sentry read, which may happen twice when the token is replaced. */
const READ_ATTEMPTS = 2;

const FAILED = 'Sentry connection failed. In your Sentry organization, uninstall Nibfin Plus, then start again from the settings page.';
const UNREACHABLE = 'Sentry could not be reached, try again. If Nibfin Plus was uninstalled in Sentry, remove the connection on the settings page and connect again.';
const NO_CONNECTION = 'No such Sentry connection.';
const NOT_YOURS = 'Only the person who connected this Sentry organization can choose its projects.';
const REGION_HOSTS: Record<string, Region> = { 'https://us.sentry.io': 'us', 'https://de.sentry.io': 'de' };

type Configured = { app: SentryApp; installations: ObjectNamespace; index: ObjectNamespace };

function configured(env: Env): Configured | Response {
  const app = sentryApp(env);
  const { INSTALLATIONS: installations, SENTRY_INSTALLATIONS: index } = env;
  if (app && installations && index) return { app, installations, index };
  log('app-config-missing');
  return new Response('not configured', { status: 503 });
}

type Visit = Configured & { secret: string; session: Session };

/** The configuration and session of a page the browser navigates to. */
async function visit(request: Request, env: Env): Promise<Visit | Response> {
  const github = client(env);
  if (github instanceof Response) return github;
  const set = configured(env);
  if (set instanceof Response) return set;
  const session = await openSession(github.secret, readCookie(request, SESSION_COOKIE));
  if (!session) return page(403, createElement(SignInPage));
  return { ...set, secret: github.secret, session };
}

const positive = (value: string | null): number | null =>
  value && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : null;

/** The repository, if the signed-in user is its admin now; or the refusal. */
const adminOf = (
  { session, installations }: Visit,
  budget: Budget,
  installation: number,
  repository: number,
): Promise<RepositoryRef | Response> =>
  connectionTarget({ session, objects: installations, form: new URLSearchParams(), installation, repository }, budget);

function credentialsOf(env: Env): AppCredentials | Response {
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (GITHUB_APP_ID && GITHUB_APP_PRIVATE_KEY) return { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };
  log('app-config-missing');
  return new Response('not configured', { status: 503 });
}

export async function sentryConnect(request: Request, env: Env): Promise<Response> {
  const context = await visit(request, env);
  if (context instanceof Response) return context;
  const query = new URL(request.url).searchParams;
  const installation = positive(query.get('installation'));
  const repository = positive(query.get('repository'));
  if (!installation || !repository) return message(404, 'No such repository.');
  const target = await adminOf(context, new Budget(GITHUB_CALLS, OBJECT_CALLS), installation, repository);
  if (target instanceof Response) return target;
  const state = randomState();
  // Who connects and for which repository travel in the signed cookie, not through Sentry.
  const held = `${context.session.userId}_${installation}_${repository}_${state}`;
  const cookie = await signState(context.secret, held, Date.now() + CONNECT_SECONDS * 1000);
  return redirect(installUrl(context.app, state), [setCookie(SENTRY_STATE_COOKIE, cookie, CONNECT_SECONDS)]);
}

export async function sentryCallback(request: Request, env: Env): Promise<Response> {
  const context = await visit(request, env);
  if (context instanceof Response) return context;
  const credentials = credentialsOf(env);
  if (credentials instanceof Response) return credentials;
  const clear = setCookie(SENTRY_STATE_COOKIE, '', 0);
  const query = new URL(request.url).searchParams;
  const held = await openState(context.secret, readCookie(request, SENTRY_STATE_COOKIE));
  const [, user, installationId, repositoryId, state] = /^(\d+)_(\d+)_(\d+)_(.+)$/.exec(held ?? '') ?? [];
  const { session, app, installations, index } = context;
  const sentryInstallation = query.get('installationId');
  const code = query.get('code');
  const organization = query.get('orgSlug');
  if (
    state === undefined || query.get('state') !== state || Number(user) !== session.userId
    || !isInstallationId(sentryInstallation) || !code || !isSlug(organization)
  ) {
    return message(400, FAILED, [['Set-Cookie', clear]]);
  }
  const installation = Number(installationId);
  const repository = Number(repositoryId);

  const budget = new Budget(GITHUB_CALLS, OBJECT_CALLS);
  // The token of the re-check is set aside before the lists draw on the budget.
  budget.takeGithub();
  const target = await adminOf(context, budget, installation, repository);
  if (target instanceof Response) {
    target.headers.append('Set-Cookie', clear);
    return target;
  }
  const failed = (status: number | null) => {
    log('sentry-connect-failed', { installation, status });
    return message(502, FAILED, [['Set-Cookie', clear]]);
  };
  const granted = await exchangeSentryCode(app, sentryInstallation, code);
  if (!granted.ok) return failed(granted.status);
  const finished = await finishInstallation(sentryInstallation, granted.data.token);
  if (!finished.ok) return failed(finished.status);
  // Sentry, not the address the browser was sent to, says which organization was connected.
  if (finished.data !== organization) return failed(null);

  const store = { objects: installations, budget };
  const entries = { objects: index, budget };
  try {
    // The index entry goes first, so that no connection is ever unreachable by its webhooks.
    await putSentryIndex(entries, sentryInstallation, installation);
    await putSentryAuth(installation, store, sentryInstallation, {
      organization,
      ...granted.data,
      connectedBy: { id: session.userId, login: session.login },
      connectedAt: new Date().toISOString(),
    });
    // A removal may have run between the check and the writes; no token is issued for what left.
    const token = await installationTokenFor(credentials, installation, [repository]);
    if (!token.ok) {
      await removeSentryAuth(installation, store, sentryInstallation);
      await dropSentryIndex(entries, sentryInstallation, installation);
      log('sentry-connection-undone', { installation, step: token.step, status: token.status });
      return message(409, 'The repository was removed while connecting; nothing was saved. Uninstall Nibfin Plus in Sentry.', [['Set-Cookie', clear]]);
    }
  } catch {
    const answer = storeFailed(installation);
    answer.headers.append('Set-Cookie', clear);
    return answer;
  }
  log('sentry-connected', { installation });
  const chosen = new URLSearchParams({ installation: String(installation), repository: String(repository), connection: sentryInstallation });
  return redirect(`/settings/sentry/project?${chosen}`, [clear]);
}

type Reading = { token: string; organization: string; data: unknown };

/**
 * Reads from Sentry with the connection's token, asking once for a newer one when Sentry answers
 * 401. A failed read is the answer to give, except a 404, which is `missing` when one is given.
 */
async function read(
  { installations, session }: Pick<Visit, 'installations' | 'session'>,
  budget: Budget,
  installation: number,
  sentryInstallation: string,
  host: Host,
  path: (organization: string) => string,
  missing?: string,
): Promise<Reading | Response> {
  const store = { objects: installations, budget };
  let rejected: string | null = null;
  try {
    for (;;) {
      const held = await sentryToken(installation, store, sentryInstallation, session.userId, rejected);
      if (held.state === 'gone') return message(404, NO_CONNECTION);
      if (held.state === 'not-yours') return message(403, NOT_YOURS);
      if (held.state !== 'ok') break;
      const { token, organization } = held;
      try {
        return { token, organization, data: await sentryGet(token, host, path(organization), READ_ATTEMPTS) };
      } catch (error) {
        const { status } = error as SentryApiError;
        if (status === 404 && missing) return message(400, missing);
        if (status !== 401 || rejected !== null) {
          log('sentry-project-failed', { installation, status });
          return message(502, UNREACHABLE);
        }
        rejected = token;
      }
    }
  } catch {
    return storeFailed(installation);
  }
  log('sentry-project-failed', { installation, status: null });
  return message(502, UNREACHABLE);
}

export async function chooseSentryProject(request: Request, env: Env): Promise<Response> {
  const context = await visit(request, env);
  if (context instanceof Response) return context;
  const query = new URL(request.url).searchParams;
  const installation = positive(query.get('installation'));
  const repository = positive(query.get('repository'));
  const connection = query.get('connection');
  if (!installation || !repository || !isInstallationId(connection)) return message(404, NO_CONNECTION);
  const budget = new Budget(GITHUB_CALLS, OBJECT_CALLS);
  const target = await adminOf(context, budget, installation, repository);
  if (target instanceof Response) return target;
  // One page of at most 100 projects only suggests; any slug can be typed.
  const answer = await read(context, budget, installation, connection, 'sentry.io', (organization) => `organizations/${organization}/projects/`);
  if (answer instanceof Response) return answer;
  const projects = (Array.isArray(answer.data) ? answer.data : [])
    .flatMap((project: unknown) => (isRecord(project) && isSlug(project.slug) ? [project.slug] : []));
  return page(200, createElement(SentryProjectPage, {
    installation,
    repository,
    fullName: target.fullName,
    connection,
    organization: answer.organization,
    projects,
  }));
}

type Project = { id: string; slug: string; region: Region };

/** The id, slug and region of a project answer; null when the answer does not give all of them. */
function projectOf(data: unknown): Project | null {
  if (!isRecord(data)) return null;
  const id = digits(data.id, 20);
  const links = isRecord(data.organization) && isRecord(data.organization.links) ? data.organization.links : {};
  const region = typeof links.regionUrl === 'string' && Object.hasOwn(REGION_HOSTS, links.regionUrl)
    ? REGION_HOSTS[links.regionUrl]
    : undefined;
  return id !== null && isSlug(data.slug) && region ? { id, slug: data.slug, region } : null;
}

export async function saveSentryChoice(request: Request, env: Env): Promise<Response> {
  const set = configured(env);
  if (set instanceof Response) return set;
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, form, installation, repository } = input;
  const connection = form.get('connection');
  const slug = form.get('project')?.trim();
  if (!isInstallationId(connection)) return message(400, 'The form is incomplete.');
  if (!isSlug(slug)) return message(400, 'The project must be a Sentry slug.');
  const verification = parseVerification(form);
  if (!verification.ok) return message(400, verification.problem);
  const credentials = credentialsOf(env);
  if (credentials instanceof Response) return credentials;

  const budget = new Budget(GITHUB_CALLS, OBJECT_CALLS);
  // The token of the re-check is set aside before the lists draw on the budget.
  budget.takeGithub();
  const target = await connectionTarget(input, budget);
  if (target instanceof Response) return target;
  const answer = await read(
    { installations: set.installations, session },
    budget,
    installation,
    connection,
    'sentry.io',
    (organization) => `projects/${organization}/${slug}/`,
    'Sentry has no such project in this organization.',
  );
  if (answer instanceof Response) return answer;
  const project = projectOf(answer.data);
  if (!project) {
    log('sentry-project-failed', { installation, status: null });
    return message(502, 'Sentry did not say where the project is hosted, or hosts it in a region Plus does not support.');
  }

  const section: PublicConnection = {
    sentryInstallation: connection,
    organization: answer.organization,
    region: project.region,
    projectId: project.id,
    projectSlug: project.slug,
    ...(verification.value ? { verification: verification.value } : {}),
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  const store = { objects: set.installations, budget };
  try {
    const saved = await saveSentryProject(installation, store, { id: repository, fullName: target.fullName }, session.userId, section);
    if (saved === 'gone') return message(404, NO_CONNECTION);
    if (saved === 'not-yours') return message(403, NOT_YOURS);
    if (saved === 'taken') {
      return message(409, 'This project already files into another repository. Disconnect Sentry there first.');
    }
    // A removal may have run between the check and the write; no token is issued for what left.
    const token = await installationTokenFor(credentials, installation, [repository]);
    if (!token.ok) {
      await deleteSection(installation, store, repository, 'sentry');
      log('sentry-connection-undone', { installation, step: token.step, status: token.status });
      return message(409, 'The repository was removed while saving; nothing was saved.');
    }
  } catch {
    return storeFailed(installation);
  }
  log('sentry-connection-saved', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

/** Removes the signed-in user's own connection with its project choices. Sentry is not called. */
export async function revokeSentry(request: Request, env: Env): Promise<Response> {
  const set = configured(env);
  if (set instanceof Response) return set;
  const github = client(env);
  if (github instanceof Response) return github;
  const session = await openSession(github.secret, readCookie(request, SESSION_COOKIE));
  if (!session || !sameOrigin(request)) return message(403, 'Sign in and send the form from this site.');
  const form = new URLSearchParams(await request.text());
  const installation = positive(form.get('installation'));
  const connection = form.get('connection');
  if (!installation || !isInstallationId(connection)) return message(400, 'The form is incomplete.');
  const budget = new Budget(GITHUB_CALLS, OBJECT_CALLS);
  const installations = await userInstallations(session.token, budget);
  if (!installations.ok) return message(502, 'GitHub could not be reached, try again.');
  if (!installations.items.some((item) => item.id === installation)) return message(404, NO_CONNECTION);
  try {
    if (!await removeSentryAuth(installation, { objects: set.installations, budget }, connection, session.userId)) {
      return message(404, NO_CONNECTION);
    }
    await dropSentryIndex({ objects: set.index, budget }, connection, installation);
  } catch {
    return storeFailed(installation);
  }
  log('sentry-authorization-removed', { installation });
  return message(200, 'The connection was removed. Also uninstall Nibfin Plus in your Sentry organization; connecting it again needs that.');
}
