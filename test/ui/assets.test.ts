import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { beforeEach, mock, test } from 'node:test';
import { createElement } from 'react';

import { page } from '../../src/routes/page.ts';
import { MessagePage } from '../../src/ui/pages/message.tsx';
import { environment, FakeGitHub, MemoryObjects, send } from '../settings/fake.ts';

const file = (path: string) => new URL(`../../public${path}`, import.meta.url);

beforeEach(() => {
  mock.restoreAll();
  mock.method(console, 'log', () => {});
  const github = new FakeGitHub();
  github.install();
  github.add(1, 'Acme', [10, 'one']);
});

test('every page links the icons and shows the logo, from files in public/', async () => {
  const env = environment(new MemoryObjects());
  const answers = [
    await send(env, '/settings'),
    await send(env, '/settings?installation=1'),
    await send(env, '/settings', { cookie: '' }),
    await send(env, '/settings?installation=99'),
    page(400, createElement(MessagePage, { text: 'Refused.' })),
  ];
  for (const answer of answers) {
    const text = await answer.text();
    const paths = [
      /<link rel="icon" type="image\/png" href="([^"]*)"\/>/,
      /<link rel="apple-touch-icon" href="([^"]*)"\/>/,
      /<header [^>]*>.*?<img src="([^"]*)" alt="Nibfin"[^>]*>.*?>Plus</,
    ].map((pattern) => pattern.exec(text)?.[1] ?? '');
    for (const path of paths) {
      assert.match(path, /^\/assets\/[\w-]+\.png$/);
      assert.ok(existsSync(file(path)), path);
    }
  }
});

// The static assets of the platform answer these files before the Worker, so no test here gets a
// live answer: the rule they are served with is checked instead.
test('the brand images may be kept for good', () => {
  assert.match(readFileSync(file('/_headers'), 'utf8'), /^\/assets\/\*\n {2}! Cache-Control\n {2}Cache-Control: public, max-age=31536000, immutable$/m);
});
