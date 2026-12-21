/*
 * Captures the pages at phone to wide desktop widths, in dark and light, into .screenshots/, and
 * fails when one is wider than its viewport. The pages come from the Worker's own handler with the fakes of the tests, and
 * the fonts from public/: no server, network or credential is involved.
 * Once: `npx playwright install --only-shell chromium`.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { chromium } from 'playwright';

import { page as answer } from '../src/routes/page.ts';
import { putNotionAuth, putNotionSection, putSection, putSentryAuth, recordOwner, setPause, turnOff } from '../src/settings/store.ts';
import { MessagePage } from '../src/ui/pages/message.tsx';
import { environment, FakeGitHub, MemoryIndex, MemoryObjects, ORIGIN, send } from '../test/settings/fake.ts';
import { APP, OTHER_UUID, UUID } from '../test/settings/sentry-testing.ts';

const WIDTHS = [375, 768, 1280, 1920];
const THEMES = ['dark', 'light'] as const;
const output = fileURLToPath(new URL('../.screenshots/', import.meta.url));

const setBy = { id: 5, login: 'alice' };
const setAt = '2026-12-10T00:00:00.000Z';
const LONG = 'a-repository-with-a-very-long-name-that-has-to-wrap-on-a-phone-screen';

// Nothing is logged: the fakes stand for GitHub.
console.log = () => {};
const github = new FakeGitHub();
github.install();
github.add(1, 'Acme', [10, 'website'], [11, LONG], [12, 'empty'], [13, `readonly-${LONG}`, false]);
github.add(2, `an-organization-${LONG}`, [20, 'one']);
const objects = new MemoryObjects();
const env = environment(objects);
// The same installation with Sentry's public integration configured.
const connectable = environment(objects, { ...APP, SENTRY_INSTALLATIONS: new MemoryIndex() });

const store = objects.store();
const website = { id: 10, fullName: 'Acme/website' };
const workflow = `.github/workflows/${LONG}.yml`;
await putSection(1, store, website, 'filing', { workflow, mode: 'write', format: 2, setBy, setAt });
await putSection(1, store, website, 'proposal', { setBy, setAt });
// The functions that are on by default, in each of their states: the website has one on by choice,
// one off and one paused; the second repository waits for confirmation, the third is on by default.
await turnOff(1, store, website, 'codeql', setBy);
await putSection(1, store, website, 'dependabot', { setBy, setAt });
await setPause(1, store, 'dependabot', website.id, setBy.id);
await recordOwner(1, store, setBy, [12]);
await putSection(1, store, website, 'sentry', {
  organization: 'acme',
  region: 'us',
  projectSlug: 'website',
  clientSecret: 'fake',
  verification: { workflow: 'deploy.yml', sourceDir: `apps/${LONG}/src`, siteBase: 'docs' },
  setBy,
  setAt,
});
await putNotionAuth(1, store, {
  accessToken: 'fake',
  refreshToken: 'fake',
  botId: 'bot',
  workspaceId: 'workspace',
  workspaceName: 'A Notion workspace with a long name',
  authorizedBy: setBy,
  authorizedAt: setAt,
});
await putNotionSection(1, store, website, { workspaceId: 'workspace', botId: 'bot', pageId: '40006b64-4a20-80da-b1a8-c2e562f95373', setBy, setAt });
for (const [sentryInstallation, organization, connectedBy] of [
  [UUID, 'acme', setBy],
  [OTHER_UUID, `an-organization-${LONG}`, { id: 6, login: 'bob' }],
] as const) {
  await putSentryAuth(1, store, sentryInstallation, {
    organization,
    token: 'fake',
    expiresAt: '2099-01-01T00:00:00.000Z',
    connectedBy,
    connectedAt: setAt,
  });
}
github.answers.set('GET /api/0/organizations/acme/projects/', () => Response.json([{ slug: 'website' }]));
for (const name of ['retest', 'sentry']) {
  await send(env, '/settings/mapping', { form: { function: name, installation: '1', source: '10', target: `Acme/${LONG}` } });
}

const accepted = () => Response.json({
  installations: [{ id: 1, account: { login: 'Acme' }, permissions: { security_events: 'read', pull_requests: 'read', vulnerability_alerts: 'read' } }],
});

const PAGES: Record<string, () => Promise<Response>> = {
  'installations': () => send(env, '/settings'),
  'installation': () => send(env, '/settings?installation=1'),
  // The same page once the installation has accepted what the alert functions read.
  'installation-accepted': async () => {
    github.answers.set('GET /user/installations', accepted);
    const response = await send(env, '/settings?installation=1');
    github.answers.delete('GET /user/installations');
    return response;
  },
  'installation-sentry': () => send(connectable, '/settings?installation=1'),
  'sentry-project': () => send(connectable, `/settings/sentry/project?installation=1&repository=10&connection=${UUID}`),
  'sign-in': () => send(env, '/settings', { cookie: '' }),
  'not-found': () => send(env, '/settings?installation=99'),
  'message': async () => answer(400, createElement(MessagePage, { text: 'The workflow must be a .yml or .yaml file in .github/workflows/.' })),
};

mkdirSync(output, { recursive: true });
const browser = await chromium.launch();
const problems: string[] = [];
try {
  for (const width of WIDTHS) {
    for (const colorScheme of THEMES) {
      const tab = await browser.newPage({ viewport: { width, height: 800 }, colorScheme });
      await tab.route('**/*', async (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        const type = pathname.startsWith('/fonts/') ? 'font/woff2' : pathname.startsWith('/assets/') ? 'image/png' : undefined;
        if (type) return route.fulfill({ body: readFileSync(new URL(`../public${pathname}`, import.meta.url)), contentType: type });
        const name = searchParams.get('page') ?? '';
        const response = await PAGES[name]?.();
        if (!response) return route.fulfill({ status: 404 });
        return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
      });
      const capture = async (name: string, fullPage = true) => {
        await tab.evaluate('document.fonts.ready');
        const wide = await tab.evaluate('document.documentElement.scrollWidth') as number;
        if (wide > width) problems.push(`${name} at ${width}px in ${colorScheme} is ${wide}px wide`);
        await tab.screenshot({ path: `${output}${name}-${width}-${colorScheme}.png`, fullPage });
      };
      for (const name of Object.keys(PAGES)) {
        await tab.goto(`${ORIGIN}/?page=${name}`);
        await capture(name);
      }
      await tab.goto(`${ORIGIN}/?page=installation`);
      await capture('first-screen', false);
      // The focus outline, which a capture of an untouched page does not show.
      await tab.locator('summary').first().focus();
      await capture('focus', false);
      // Every disclosure opened, which the page itself never does.
      await tab.evaluate('document.querySelectorAll("details").forEach((item) => { item.open = true; })');
      await capture('installation-open');
      await tab.goto(`${ORIGIN}/?page=installation-accepted`);
      await tab.evaluate('document.querySelectorAll("details").forEach((item) => { item.open = true; })');
      await capture('installation-accepted-open');
      await tab.goto(`${ORIGIN}/?page=installation-sentry`);
      await tab.evaluate('document.querySelectorAll("details").forEach((item) => { item.open = true; })');
      await capture('installation-sentry-open');
      await tab.close();
    }
  }
} finally {
  await browser.close();
}
process.stdout.write(`Captured into ${output}\n`);
if (problems.length) {
  process.stderr.write(`${problems.join('\n')}\n`);
  process.exitCode = 1;
}
