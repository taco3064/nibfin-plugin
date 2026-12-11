/*
 * The settings page and the routes that save and delete a mapping, a filing setting, a Worker
 * Proposal sync setting, a Sentry connection or a Notion page mapping, and revoke a Notion connection. What the user may see and change
 * is read live with the user's own token on every request; ids the browser sends are never trusted
 * without that check.
 */
import { installationTokenFor, type AppCredentials, type Failure } from '../github/app.ts';
import type { Env } from '../index.ts';
import { parseConnection, REGIONS, type SentryConnection } from '../sentry/connection.ts';
import { listChildren, revokeToken } from '../notion/api.ts';
import { MAX_ROUTE_GITHUB_CALLS, MAX_SAVE_NOTION_CALLS, NotionCalls } from '../notion/budget.ts';
import { dropAndRestore, NotionConnection, revokeConnection, type Stores } from '../notion/connection.ts';
import { isKeyPart, pageIdOf } from '../notion/ids.ts';
import { putPages } from '../notion/workspace.ts';
import { openSession, readCookie, SESSION_COOKIE, type Session } from '../session/cookie.ts';
import { Budget } from '../settings/budget.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { log } from '../settings/log.ts';
import { adminRepository, checkMapping, type Refusal } from '../settings/mapping.ts';
import { installationRepositories, userInstallations } from '../settings/reach.ts';
import {
  deleteMapping,
  deleteSection,
  deleteNotionSection,
  drop,
  FUNCTIONS,
  getNotionAuth,
  linkKey,
  listNotionAuths,
  planNotionRevoke,
  putLink,
  putMapping,
  putSection,
  putNotionSection,
  type FunctionName,
  type Mapping,
  type NotionAuthSummary,
  type NotionSection,
  type ProposalSection,
  type ObjectNamespace,
  type RepositoryRef,
  type Store,
} from '../settings/store.ts';
import { client, html, message, page, redirect, sameOrigin, type Html } from './page.ts';

const TITLES: Record<FunctionName, string> = {
  retest: 'Verification notice / retest',
  filing: 'Run filing',
  notion: 'Spec sync / Notion',
  proposal: 'Spec sync / Worker Proposal',
  sentry: 'Error filing / Sentry',
};

const REFUSALS: Record<Refusal, string> = {
  'not-installed': 'Plus is not installed on both repositories, or you cannot reach one of them.',
  'not-admin': 'You need admin permission on both repositories.',
};

const CUT_SHORT = html`<p>The list was cut short: GitHub holds more than one request can read.</p>`;
const signIn = () => page(200, html`<p><a href="/login">Sign in with GitHub</a></p>`);
const notFound = (truncated: boolean) =>
  page(404, html`<p>No such installation.</p>${truncated ? CUT_SHORT : ''}`);

function githubFailed(failure: Failure): Response {
  log('settings-github-failed', { step: failure.step, status: failure.status });
  // A token GitHub no longer accepts is a session that has ended.
  if (failure.status === 401) return signIn();
  return message(502, 'GitHub could not be reached, try again.');
}

function storeFailed(installation: number): Response {
  log('settings-store-failed', { installation });
  return message(500, 'The settings could not be read or written, try again.');
}

type Visit = { session: Session; objects: ObjectNamespace };

/** The session and storage of a settings request, or the answer when either is missing. */
async function open(request: Request, env: Env): Promise<Visit | Response | null> {
  const app = client(env);
  if (app instanceof Response) return app;
  if (!env.INSTALLATIONS) {
    log('app-config-missing');
    return new Response('not configured', { status: 503 });
  }
  const session = await openSession(app.secret, readCookie(request, SESSION_COOKIE));
  return session && { session, objects: env.INSTALLATIONS };
}

const positive = (value: string | null): number | null =>
  value && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : null;

function mappingRow(mapping: Mapping): Html {
  return html`<li>${TITLES[mapping.function]}: ${mapping.target.fullName}, set by ${mapping.setBy.login}
<form method="post" action="/settings/mapping/delete">
<input type="hidden" name="function" value="${mapping.function}">
<input type="hidden" name="installation" value="${mapping.source.installationId}">
<input type="hidden" name="source" value="${mapping.source.repositoryId}">
<button>Delete mapping</button></form></li>`;
}

const WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const FORMAT_README = 'https://github.com/taco3064/nibfin-plugin#filing-a-workflows-failures';

/** A repository's filing setting, as it is saved or as the Worker variables give it. */
type Filing = { workflow: string; mode?: string; format: number; setBy?: { login: string }; setAt?: string };

/** What files a repository's workflow failures, with the form that saves the setting. */
function filingBlock(installation: number, { id, sections }: RepositorySettings): Html {
  const section = sections.filing;
  const value = section?.value as Filing | undefined;
  let state = html`<p>Not set.</p>`;
  if (value && section?.source === 'variables') {
    state = html`<p>${value.workflow}, mode ${value.mode ?? 'off'}, list version ${value.format} (from Worker variables)</p>`;
  } else if (value) {
    state = html`<ul><li>Workflow: ${value.workflow}</li><li>Mode: ${value.mode ?? 'off'}</li><li>List version: ${value.format}</li>
<li>Set by ${value.setBy?.login ?? 'unknown'} at ${value.setAt ?? 'unknown'}</li></ul>
<form method="post" action="/settings/filing/delete">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${id}">
<button>Delete filing setting</button></form>`;
  }
  return html`<h4>${TITLES.filing}</h4>${state}
<form method="post" action="/settings/filing">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${id}">
<label>Workflow file <input name="workflow" placeholder=".github/workflows/ci.yml" required></label>
<label>Mode <select name="mode"><option value="log">log</option><option value="write">write</option></select></label>
<label>List version <select name="format"><option value="2">version 2</option><option value="1">version 1 (deprecated, accepted for one release cycle)</option></select></label>
<button>Save</button></form>
<p>The workflow uploads its requests in the <a href="${FORMAT_README}">public list format</a>. The list version decides only what is filed for a run without a usable list, since each file carries its own version. A new request is assigned to the person its entry names, else to the admin who saves this. A saved setting replaces the Worker variables for this repository.</p>`;
}

/** Where a repository's verification notice goes, with the form that saves its mapping. */
function retestBlock(installation: number, { id, sections, mappings }: RepositorySettings): Html {
  const mapping = mappings.find((saved) => saved.function === 'retest');
  const listed = sections.retest?.source === 'variables' ? sections.retest.value as { target: string } : undefined;
  const current = mapping
    ? html`<ul>${mappingRow(mapping)}</ul>`
    : html`<p>${listed ? `${listed.target} (from Worker variables)` : 'Not set.'}</p>`;
  return html`<h4>${TITLES.retest}</h4>${current}
<form method="post" action="/settings/mapping">
<input type="hidden" name="function" value="retest">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="source" value="${id}">
<label>Target repository <input name="target" placeholder="owner/repo" required></label>
<button>Save</button></form>
<p>The target gets a dispatch when this repository's verification passes, or, if it has no verification line, when a delivered Issue closes. A saved mapping replaces the Worker variables for this repository. Deleting it stops the notice, except for a repository named in <code>RETEST_SOURCES</code>, which then falls back to the variables.</p>`;
}

/** A saved connection without its secrets, which are only named as set or not. */
function connectionDetails(connection: SentryConnection, installation: number, repository: number): Html {
  const { organization, region, projectSlug, apiToken, verification, setBy, setAt } = connection;
  const checked = verification
    ? `workflow ${verification.workflow}, source directory ${verification.sourceDir}, site base ${verification.siteBase ?? 'none'}`
    : 'not set';
  return html`<ul><li>Organization: ${organization}</li><li>Region: ${region}</li><li>Project: ${projectSlug}</li>
<li>Client secret: set</li><li>API token: ${apiToken ? 'set' : 'not set'}</li><li>Verification: ${checked}</li>
<li>Set by ${setBy.login} at ${setAt}</li></ul>
<form method="post" action="/settings/sentry/delete">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${repository}">
<button>Disconnect Sentry</button></form>`;
}

/** The form is always blank: what is saved replaces the whole connection. */
function connectionForm(installation: number, repository: number): Html {
  return html`<form method="post" action="/settings/sentry">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${repository}">
<p><label>Organization slug <input name="organization" required></label>
<label>Region <select name="region">${REGIONS.map((region) => html`<option value="${region}">${region}</option>`)}</select></label>
<label>Project slug <input name="project" required></label></p>
<p><label>Client secret <input type="password" name="clientSecret" autocomplete="off" required></label>
<label>API token (optional) <input type="password" name="apiToken" autocomplete="off"></label></p>
<p>Verification (optional): <label>Deploy workflow file <input name="workflow" placeholder="deploy.yml"></label>
<label>Source directory <input name="sourceDir" placeholder="src"></label>
<label>Site base <input name="siteBase"></label></p>
<button>Connect Sentry</button></form>`;
}

type Place = { origin: string; installation: number };

function sentryBlock(section: RepositorySettings['sections']['sentry'], repository: number, place: Place): Html {
  const { origin, installation } = place;
  const webhook = `${origin}/sentry?installation=${installation}&repository=${repository}`;
  let state = html`<p>Not set.</p>`;
  if (section?.source === 'stored') state = connectionDetails(section.value as SentryConnection, installation, repository);
  else if (section) state = html`<p><code>${JSON.stringify(section.value)}</code> (from Worker variables)</p>`;
  return html`<h4>${TITLES.sentry}</h4>${state}<p>Webhook URL to enter in Sentry: <code>${webhook}</code></p>
${connectionForm(installation, repository)}`;
}

/** The Notion connections of an installation, and those of them the signed-in user made. */
type Connections = { all: NotionAuthSummary[]; own: NotionAuthSummary[] };

/** The page a repository is mapped to, with the form that maps one using the user's own connection. */
function notionBlock(installation: number, { id, sections }: RepositorySettings, { all, own }: Connections): Html {
  const section = sections.notion;
  let current = html`<p>Not set.</p>`;
  if (section?.source === 'variables') {
    current = html`<p><code>${JSON.stringify(section.value)}</code> (from Worker variables)</p>`;
  } else if (section) {
    const { pageId, workspaceId, setBy } = section.value as NotionSection;
    const workspace = all.find((auth) => auth.workspaceId === workspaceId)?.workspaceName ?? String(workspaceId);
    current = html`<p>Page <code>${String(pageId)}</code> of ${workspace}, set by ${String(setBy?.login)} (saved)</p>
<form method="post" action="/settings/notion/delete">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${id}">
<button>Delete page mapping</button></form>`;
  }
  const options = own.map((auth) => html`<option value="${auth.workspaceId}:${auth.botId}">${auth.workspaceName}</option>`);
  const form = own.length
    ? html`<form method="post" action="/settings/notion">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${id}">
<label>Your Notion connection <select name="authorization">${options}</select></label>
<label>Page <input name="page" placeholder="Page URL or id" required></label>
<button>Save</button></form>`
    : html`<p>Connect your Notion to map a page.</p>`;
  return html`<h4>${TITLES.notion}</h4>${current}${form}`;
}

/** Whether the repository files Worker Proposal versions, with the forms that turn this on and off. */
function proposalBlock(installation: number, { id, sections }: RepositorySettings): Html {
  const value = sections.proposal?.value as ProposalSection | undefined;
  const state = value
    ? html`<p>On, set by ${value.setBy.login} at ${value.setAt}</p>
<form method="post" action="/settings/proposal/delete">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${id}">
<button>Turn off</button></form>`
    : html`<p>Off</p>`;
  return html`<h4>${TITLES.proposal}</h4>${state}
<form method="post" action="/settings/proposal">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="repository" value="${id}">
<button>Turn on</button></form>
<p>While on, the repository files the Worker's <code>nibfin-proposal-updated</code> events in its "Spec updated" request, and a new request is assigned to the admin who turned this on. Turning it on again replaces that admin.</p>`;
}

/** The installation's Notion connections; only their owner gets a button to revoke one. */
function connectionList(installation: number, { all, own }: Connections): Html {
  const rows = all.map((auth) => {
    const revoke = own.includes(auth)
      ? html`<form method="post" action="/settings/notion/revoke">
<input type="hidden" name="installation" value="${installation}">
<input type="hidden" name="workspace" value="${auth.workspaceId}">
<input type="hidden" name="bot" value="${auth.botId}">
<button>Revoke</button></form>`
      : '';
    return html`<li>${auth.workspaceName}, connected by ${auth.authorizedBy.login}${revoke}</li>`;
  });
  return html`<h3>Notion connections</h3><ul>${rows}</ul><p><a href="/notion/connect?installation=${installation}">Connect Notion</a></p>`;
}

function repositoryBlock(repository: RepositorySettings, place: Place, connections: Connections): Html {
  const { id, fullName, sections, mappings } = repository;
  const blocks = [
    filingBlock(place.installation, repository),
    notionBlock(place.installation, repository, connections),
    proposalBlock(place.installation, repository),
    sentryBlock(sections.sentry, id, place),
  ];
  const others = mappings.filter((mapping) => mapping.function !== 'retest');
  const rows = others.length ? html`<h4>Mappings</h4><ul>${others.map(mappingRow)}</ul>` : '';
  return html`<section><h3>${fullName}</h3>${retestBlock(place.installation, repository)}${blocks}${rows}</section>`;
}

export async function settings(request: Request, env: Env): Promise<Response> {
  const context = await open(request, env);
  if (context instanceof Response) return context;
  if (!context) return signIn();
  const { token, login } = context.session;
  const budget = new Budget();
  const installations = await userInstallations(token, budget);
  if (!installations.ok) return githubFailed(installations);

  const requested = new URL(request.url).searchParams.get('installation');
  if (requested === null) {
    const items = installations.items.map(
      (item) => html`<li><a href="/settings?installation=${item.id}">${item.login}</a></li>`,
    );
    return page(200, html`<h1>Installations</h1><p>Signed in as ${login}.</p>
<form method="post" action="/logout"><button>Sign out</button></form>
<ul>${items}</ul>${installations.truncated ? CUT_SHORT : ''}`);
  }

  const installation = installations.items.find((item) => item.id === positive(requested));
  if (!installation) return notFound(installations.truncated);
  const repositories = await installationRepositories(token, budget, installation.id);
  if (!repositories.ok) return githubFailed(repositories);

  const admin = repositories.items.filter((repository) => repository.admin);
  let known: RepositorySettings[] = [];
  const connections: Connections = { all: [], own: [] };
  if (admin.length) {
    try {
      // One read for all of them; a repository the user does not administer is never sent.
      known = await repositorySettings(env, installation.id, admin, budget);
      connections.all = await listNotionAuths(installation.id, { objects: context.objects, budget });
      connections.own = connections.all.filter((auth) => auth.authorizedBy.id === context.session.userId);
    } catch {
      return storeFailed(installation.id);
    }
  }
  const others = repositories.items.filter((repository) => !repository.admin);
  const { origin } = new URL(request.url);
  return page(200, html`<h1>${installation.login}</h1><p><a href="/settings">All installations</a></p>
${repositories.truncated ? CUT_SHORT : ''}
${known.length ? connectionList(installation.id, connections) : ''}
${known.map((repository) => repositoryBlock(repository, { origin, installation: installation.id }, connections))}
${others.length ? html`<h3>Without admin permission</h3><ul>${others.map((item) => html`<li>${item.fullName}</li>`)}</ul>` : ''}`);
}

type Change = Visit & { form: URLSearchParams; name: FunctionName; installation: number; source: number };

/** The checks a change starts with: a session, the Worker's own origin and the common fields. */
async function change(request: Request, env: Env): Promise<Change | Response> {
  const context = await open(request, env);
  if (context instanceof Response) return context;
  if (!context || !sameOrigin(request)) return message(403, 'Sign in and send the form from this site.');
  const form = new URLSearchParams(await request.text());
  const name = FUNCTIONS.find((known) => known === form.get('function'));
  const installation = positive(form.get('installation'));
  const source = positive(form.get('source'));
  if (!name || !installation || !source) return message(400, 'The form is incomplete.');
  return { ...context, form, name, installation, source };
}

const refused = (refusal: Refusal, installation: number) => {
  log('mapping-refused', { installation });
  return message(403, REFUSALS[refusal]);
};

/**
 * Deletes the link of a replaced or deleted mapping. A link that stays after a failure is
 * harmless: a removal deletes a mapping through it only while it names that target.
 */
async function dropLink(store: Store, { function: name, source, target }: Mapping): Promise<void> {
  if (target.installationId === source.installationId) return;
  try {
    await drop(target.installationId, store, {
      links: [linkKey({
        targetRepositoryId: target.repositoryId,
        function: name,
        sourceInstallationId: source.installationId,
        sourceRepositoryId: source.repositoryId,
      })],
    });
  } catch {
    log('old-link-left', { installation: target.installationId });
  }
}

export async function saveMapping(request: Request, env: Env): Promise<Response> {
  const input = await change(request, env);
  if (input instanceof Response) return input;
  const { session, objects, form, name, installation, source } = input;
  const target = form.get('target')?.trim() ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(target)) return message(400, 'The target must be owner/repo.');
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    log('app-config-missing');
    return new Response('not configured', { status: 503 });
  }
  const credentials: AppCredentials = { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY };

  const budget = new Budget();
  // The two tokens of the re-check are set aside before the lists draw on the budget.
  budget.takeGithub(2);
  const checked = await checkMapping(session.token, budget, { installationId: installation, repositoryId: source }, target);
  if (!checked.ok) return 'refusal' in checked ? refused(checked.refusal, installation) : githubFailed(checked);

  const mapping: Mapping = {
    function: name,
    source: checked.source,
    target: checked.target,
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  const store = { objects, budget };
  const across = mapping.target.installationId !== installation;
  try {
    // The link goes first, so that no mapping across installations is ever without it.
    if (across) {
      await putLink(mapping.target.installationId, store, {
        targetRepositoryId: mapping.target.repositoryId,
        function: name,
        sourceInstallationId: installation,
        sourceRepositoryId: source,
      });
    }
    const previous = await putMapping(installation, store, mapping);
    if (previous && (previous.target.installationId !== mapping.target.installationId
      || previous.target.repositoryId !== mapping.target.repositoryId)) {
      await dropLink(store, previous);
    }
    // A removal may have run between the check and the writes; no token is issued for what left.
    for (const side of [mapping.source, mapping.target]) {
      const token = await installationTokenFor(credentials, side.installationId, [side.repositoryId]);
      if (token.ok) continue;
      await deleteMapping(installation, store, name, source);
      await dropLink(store, mapping);
      log('mapping-undone', { installation, step: token.step, status: token.status });
      return message(409, 'A repository was removed while saving; nothing was saved.');
    }
  } catch {
    return storeFailed(installation);
  }
  log('mapping-saved', { installation, repositories: [source, mapping.target.repositoryId] });
  return redirect(`/settings?installation=${installation}`);
}

export async function removeMapping(request: Request, env: Env): Promise<Response> {
  const input = await change(request, env);
  if (input instanceof Response) return input;
  const { session, objects, name, installation, source } = input;
  const budget = new Budget();
  const installations = await userInstallations(session.token, budget);
  if (!installations.ok) return githubFailed(installations);
  if (!installations.items.some((item) => item.id === installation)) return refused('not-installed', installation);
  const checked = await adminRepository(session.token, budget, installation, (item) => item.id === source);
  if (!checked.ok) return 'refusal' in checked ? refused(checked.refusal, installation) : githubFailed(checked);

  const store = { objects, budget };
  try {
    const deleted = await deleteMapping(installation, store, name, source);
    if (deleted) await dropLink(store, deleted);
  } catch {
    return storeFailed(installation);
  }
  log('mapping-deleted', { installation, repositories: [source] });
  return redirect(`/settings?installation=${installation}`);
}

type ConnectionChange = Visit & { form: URLSearchParams; installation: number; repository: number };

/** The checks a change to a repository's section starts with, as `change` makes them for a mapping. */
async function connectionChange(request: Request, env: Env): Promise<ConnectionChange | Response> {
  const context = await open(request, env);
  if (context instanceof Response) return context;
  if (!context || !sameOrigin(request)) return message(403, 'Sign in and send the form from this site.');
  const form = new URLSearchParams(await request.text());
  const installation = positive(form.get('installation'));
  const repository = positive(form.get('repository'));
  if (!installation || !repository) return message(400, 'The form is incomplete.');
  return { ...context, form, installation, repository };
}

/** The repository, read live with the user's token, if the user is its admin; or the refusal. */
async function connectionTarget(
  input: ConnectionChange,
  budget: Budget,
  refusal: 'sentry-connection-refused' | 'filing-setting-refused' | 'proposal-setting-refused' = 'sentry-connection-refused',
): Promise<RepositoryRef | Response> {
  const { session, installation, repository } = input;
  const refuse = (text: string) => {
    log(refusal, { installation });
    return message(403, text);
  };
  const notInstalled = 'Plus is not installed on the repository, or you cannot reach it.';
  const installations = await userInstallations(session.token, budget);
  if (!installations.ok) return githubFailed(installations);
  if (!installations.items.some((item) => item.id === installation)) return refuse(notInstalled);
  const checked = await adminRepository(session.token, budget, installation, (item) => item.id === repository);
  if (checked.ok) return checked.repository;
  if (!('refusal' in checked)) return githubFailed(checked);
  return refuse(checked.refusal === 'not-admin' ? 'You need admin permission on the repository.' : notInstalled);
}

export async function saveConnection(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, form, installation, repository } = input;
  const parsed = parseConnection(form);
  if (!parsed.ok) return message(400, parsed.problem);
  const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY } = env;
  if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY) {
    log('app-config-missing');
    return new Response('not configured', { status: 503 });
  }

  const budget = new Budget();
  // The token of the re-check is set aside before the lists draw on the budget.
  budget.takeGithub();
  const target = await connectionTarget(input, budget);
  if (target instanceof Response) return target;

  const connection: SentryConnection = {
    ...parsed.value,
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  const store = { objects, budget };
  try {
    await putSection(installation, store, { id: repository, fullName: target.fullName }, 'sentry', connection);
    // A removal may have run between the check and the write; no token is issued for what left.
    const token = await installationTokenFor({ GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY }, installation, [repository]);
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

export async function removeConnection(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { objects, installation, repository } = input;
  const budget = new Budget();
  const target = await connectionTarget(input, budget);
  if (target instanceof Response) return target;
  try {
    await deleteSection(installation, { objects, budget }, repository, 'sentry');
  } catch {
    return storeFailed(installation);
  }
  log('sentry-connection-deleted', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

type NotionChange = Visit & { form: URLSearchParams; installation: number; stores: Stores; budget: Budget };

/** The checks a Notion change starts with: a session, the Worker's own origin and the installation. */
async function notionChange(request: Request, env: Env, objectCalls: number): Promise<NotionChange | Response> {
  const context = await open(request, env);
  if (context instanceof Response) return context;
  if (!context || !sameOrigin(request)) return message(403, 'Sign in and send the form from this site.');
  if (!env.NOTION_WORKSPACES) {
    log('app-config-missing');
    return new Response('not configured', { status: 503 });
  }
  const form = new URLSearchParams(await request.text());
  const installation = positive(form.get('installation'));
  if (!installation) return message(400, 'The form is incomplete.');
  const budget = new Budget(MAX_ROUTE_GITHUB_CALLS, objectCalls);
  const stores = {
    installations: { objects: context.objects, budget },
    workspaces: { objects: env.NOTION_WORKSPACES, budget },
  };
  return { ...context, form, installation, stores, budget };
}

/** The repository of the form, only if the user reaches its installation and is its admin. */
async function formRepository({ session, form, installation, budget }: NotionChange): Promise<RepositoryRef | Response> {
  const id = positive(form.get('repository'));
  if (!id) return message(400, 'The form is incomplete.');
  const installations = await userInstallations(session.token, budget);
  if (!installations.ok) return githubFailed(installations);
  if (!installations.items.some((item) => item.id === installation)) return refused('not-installed', installation);
  const checked = await adminRepository(session.token, budget, installation, (item) => item.id === id);
  if (!checked.ok) return 'refusal' in checked ? refused(checked.refusal, installation) : githubFailed(checked);
  return checked.repository;
}

function pageRefused(status: number, installation: number, text: string): Response {
  log('notion-mapping-refused', { installation, status });
  return message(status, text);
}

const CONNECTION_REMOVED = 'Your Notion connection was removed; connect again.';

const notionClient = ({ NOTION_CLIENT_ID: id, NOTION_CLIENT_SECRET: secret }: Env) => (id && secret ? { id, secret } : null);

/** Maps a page to a repository, read from now on with the signed-in admin's own connection. */
export async function savePage(request: Request, env: Env): Promise<Response> {
  // The eight object calls of a save that replaces a page; a revocation found on the way takes six.
  const input = await notionChange(request, env, 8);
  if (input instanceof Response) return input;
  const { session, form, installation, stores } = input;
  const repository = await formRepository(input);
  if (repository instanceof Response) return repository;
  const pageId = pageIdOf(form.get('page') ?? '');
  if (!pageId) return message(400, 'The page must be a Notion page URL or id.');
  const [workspaceId, botId] = (form.get('authorization') ?? '').split(':');
  if (!isKeyPart(workspaceId) || !isKeyPart(botId)) return message(400, 'The form is incomplete.');

  try {
    const auth = await getNotionAuth(installation, stores.installations, { workspaceId, botId, userId: session.userId });
    if (!auth) return pageRefused(403, installation, 'Use your own Notion connection.');
    const connection = new NotionConnection(auth, {
      client: notionClient(env),
      store: stores.installations,
      installationId: installation,
      calls: new NotionCalls(MAX_SAVE_NOTION_CALLS),
    });
    const readable = await connection.call((token) => listChildren(token, pageId, { pageSize: 1 }));
    if (connection.revoked) {
      await revokeConnection(stores, installation, connection.revoked.auth, connection.revoked.uses);
      log('notion-authorization-revoked', { installation });
      return message(409, CONNECTION_REMOVED);
    }
    if (!readable.ok) {
      return readable.status === 404 || readable.status === 403
        ? pageRefused(409, installation, 'The page is not shared with this Notion connection.')
        : pageRefused(502, installation, 'Notion could not be reached, try again.');
    }

    const section: NotionSection = {
      workspaceId,
      botId,
      pageId,
      setBy: { id: session.userId, login: session.login },
      setAt: new Date().toISOString(),
    };
    const entry = { pageId, installationId: installation, repositoryId: repository.repositoryId };
    // The entry goes first, so that a failure cannot leave the section without it, and again after
    // the section, since a path that dropped it may have read the sections before this one.
    await putPages(stores.workspaces, workspaceId, [entry]);
    const target = { id: repository.repositoryId, fullName: repository.fullName };
    const written = await putNotionSection(installation, stores.installations, target, section);
    if (!written.ok) return pageRefused(409, installation, CONNECTION_REMOVED);
    await putPages(stores.workspaces, workspaceId, [entry]);
    const { previous } = written;
    if (previous && (previous.workspaceId !== workspaceId || previous.pageId !== pageId)) {
      await dropAndRestore(stores, installation, previous.workspaceId, [{ ...entry, pageId: previous.pageId }]);
    }
  } catch {
    return storeFailed(installation);
  }
  log('notion-mapping-saved', { installation, repositories: [repository.repositoryId] });
  return redirect(`/settings?installation=${installation}`);
}

/** Deletes a repository's page mapping, whoever set it; the connection it used stays. */
export async function removePage(request: Request, env: Env): Promise<Response> {
  const input = await notionChange(request, env, 4);
  if (input instanceof Response) return input;
  const { installation, stores } = input;
  const repository = await formRepository(input);
  if (repository instanceof Response) return repository;
  const { repositoryId } = repository;
  try {
    const deleted = await deleteNotionSection(installation, stores.installations, repositoryId);
    if (deleted) {
      const entry = { pageId: deleted.pageId, installationId: installation, repositoryId };
      await dropAndRestore(stores, installation, deleted.workspaceId, [entry]);
    }
  } catch {
    return storeFailed(installation);
  }
  log('notion-mapping-deleted', { installation, repositories: [repositoryId] });
  return redirect(`/settings?installation=${installation}`);
}

/** Revokes the signed-in user's own connection: no field of the form can name another user's. */
export async function revokeNotion(request: Request, env: Env): Promise<Response> {
  const input = await notionChange(request, env, 5);
  if (input instanceof Response) return input;
  const { session, form, installation, stores, budget } = input;
  const workspaceId = form.get('workspace');
  const botId = form.get('bot');
  if (!isKeyPart(workspaceId) || !isKeyPart(botId)) return message(400, 'The form is incomplete.');
  const installations = await userInstallations(session.token, budget);
  if (!installations.ok) return githubFailed(installations);
  if (!installations.items.some((item) => item.id === installation)) return refused('not-installed', installation);

  let atNotion: boolean;
  try {
    const key = { workspaceId, botId, userId: session.userId };
    const { auth, uses } = await planNotionRevoke(installation, stores.installations, key);
    if (!auth) return message(404, 'No such Notion connection.');
    const client = notionClient(env);
    atNotion = client !== null && (await revokeToken(client, auth.accessToken)).ok;
    if (!atNotion) log('notion-revoke-at-notion-failed', { installation });
    await revokeConnection(stores, installation, auth, uses);
  } catch {
    return storeFailed(installation);
  }
  log('notion-connection-revoked', { installation });
  if (atNotion) return redirect(`/settings?installation=${installation}`);
  return message(200, 'The connection was deleted here, but Notion could not be told. Also remove the connection in Notion.');
}

export async function saveFiling(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, form, installation, repository } = input;
  const workflow = form.get('workflow')?.trim() ?? '';
  const mode = form.get('mode');
  const format = form.get('format');
  if (!WORKFLOW.test(workflow)) return message(400, 'The workflow must be a .yml or .yaml file in .github/workflows/.');
  if (mode !== 'log' && mode !== 'write') return message(400, 'The mode must be log or write.');
  if (format !== '1' && format !== '2') return message(400, 'The list version must be 1 or 2.');

  const budget = new Budget();
  const target = await connectionTarget(input, budget, 'filing-setting-refused');
  if (target instanceof Response) return target;
  const setting = {
    workflow,
    mode,
    format: Number(format),
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  try {
    await putSection(installation, { objects, budget }, { id: repository, fullName: target.fullName }, 'filing', setting);
  } catch {
    return storeFailed(installation);
  }
  log('filing-setting-saved', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

export async function removeFiling(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { objects, installation, repository } = input;
  const budget = new Budget();
  const target = await connectionTarget(input, budget, 'filing-setting-refused');
  if (target instanceof Response) return target;
  try {
    await deleteSection(installation, { objects, budget }, repository, 'filing');
  } catch {
    return storeFailed(installation);
  }
  log('filing-setting-deleted', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

export async function saveProposal(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { session, objects, installation, repository } = input;
  const budget = new Budget();
  const target = await connectionTarget(input, budget, 'proposal-setting-refused');
  if (target instanceof Response) return target;
  const setting: ProposalSection = {
    setBy: { id: session.userId, login: session.login },
    setAt: new Date().toISOString(),
  };
  try {
    await putSection(installation, { objects, budget }, { id: repository, fullName: target.fullName }, 'proposal', setting);
  } catch {
    return storeFailed(installation);
  }
  log('proposal-setting-saved', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}

export async function removeProposal(request: Request, env: Env): Promise<Response> {
  const input = await connectionChange(request, env);
  if (input instanceof Response) return input;
  const { objects, installation, repository } = input;
  const budget = new Budget();
  const target = await connectionTarget(input, budget, 'proposal-setting-refused');
  if (target instanceof Response) return target;
  try {
    await deleteSection(installation, { objects, budget }, repository, 'proposal');
  } catch {
    return storeFailed(installation);
  }
  log('proposal-setting-deleted', { installation, repositories: [repository] });
  return redirect(`/settings?installation=${installation}`);
}
