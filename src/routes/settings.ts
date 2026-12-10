/*
 * The settings page and the routes that save and delete a mapping. What the user may see and change
 * is read live with the user's own token on every request; ids the browser sends are never trusted
 * without that check.
 */
import { installationTokenFor, type AppCredentials, type Failure } from '../github/app.ts';
import type { Env } from '../index.ts';
import { openSession, readCookie, SESSION_COOKIE, type Session } from '../session/cookie.ts';
import { Budget } from '../settings/budget.ts';
import { repositorySettings, type RepositorySettings } from '../settings/index.ts';
import { log } from '../settings/log.ts';
import { adminRepository, checkMapping, type Refusal } from '../settings/mapping.ts';
import { installationRepositories, userInstallations } from '../settings/reach.ts';
import {
  deleteMapping,
  drop,
  FUNCTIONS,
  linkKey,
  putLink,
  putMapping,
  type FunctionName,
  type Mapping,
  type ObjectNamespace,
  type Store,
} from '../settings/store.ts';
import { client, html, message, page, redirect, sameOrigin, type Html } from './page.ts';

const TITLES: Record<FunctionName, string> = {
  retest: 'Verification notice / retest',
  filing: 'Run filing',
  notion: 'Spec sync / Notion',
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

/** The functions that do not act on saved mappings yet; retest has its own form. */
const NOT_MOVED = FUNCTIONS.filter((name) => name !== 'retest');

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

function repositoryBlock(installation: number, repository: RepositorySettings): Html {
  const { fullName, sections, mappings } = repository;
  const blocks = NOT_MOVED.map((name) => {
    const section = sections[name];
    if (!section) return html`<h4>${TITLES[name]}</h4><p>Not set.</p>`;
    const from = section.source === 'stored' ? 'saved' : 'from Worker variables';
    return html`<h4>${TITLES[name]}</h4><p><code>${JSON.stringify(section.value)}</code> (${from})</p>`;
  });
  const others = mappings.filter((mapping) => mapping.function !== 'retest');
  const rows = others.length ? html`<h4>Mappings</h4><ul>${others.map(mappingRow)}</ul>` : '';
  return html`<section><h3>${fullName}</h3>${retestBlock(installation, repository)}${blocks}${rows}</section>`;
}

function mappingForm(installation: number, repositories: RepositorySettings[]): Html {
  return html`<h3>Save a mapping</h3><p>A mapping saved here takes effect when its function moves onto stored settings.</p>
<form method="post" action="/settings/mapping">
<input type="hidden" name="installation" value="${installation}">
<label>Function <select name="function">${NOT_MOVED.map((name) => html`<option value="${name}">${TITLES[name]}</option>`)}</select></label>
<label>Source <select name="source">${repositories.map(({ id, fullName }) => html`<option value="${id}">${fullName}</option>`)}</select></label>
<label>Target repository <input name="target" placeholder="owner/repo" required></label>
<button>Save</button></form>`;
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
  if (admin.length) {
    try {
      // One read for all of them; a repository the user does not administer is never sent.
      known = await repositorySettings(env, installation.id, admin, budget);
    } catch {
      return storeFailed(installation.id);
    }
  }
  const others = repositories.items.filter((repository) => !repository.admin);
  return page(200, html`<h1>${installation.login}</h1><p><a href="/settings">All installations</a></p>
${repositories.truncated ? CUT_SHORT : ''}
${known.map((repository) => repositoryBlock(installation.id, repository))}
${known.length ? mappingForm(installation.id, known) : ''}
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
