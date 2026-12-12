import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { stylesheetModule } from '../../scripts/stylesheet.ts';
import { stylesheet } from '../../src/ui/stylesheet.ts';

const file = (path: string) => new URL(`../../${path}`, import.meta.url);

test('the committed stylesheet is what the theme compiles to now', () => {
  assert.equal(readFileSync(file('src/ui/stylesheet.ts'), 'utf8'), stylesheetModule(), 'run `npm run build:css`');
});

test('the stylesheet loads nothing but fonts the Worker serves', () => {
  const urls = [...stylesheet.matchAll(/url\(\s*["']?([^"')]*)/g)].map(([, url = '']) => url);
  assert.equal(urls.length, 4);
  for (const url of urls) {
    assert.match(url, /^\/fonts\/[\w.-]+\.woff2$/);
    assert.ok(existsSync(file(`public${url}`)), url);
  }
  assert.ok(!stylesheet.includes('@import'));
});

test('the font families are the ones the theme names', () => {
  const declared = [...stylesheet.matchAll(/@font-face\{font-family:([^;]*);/g)].map(([, family = '']) => family.replaceAll(/["']/g, ''));
  const named = [...readFileSync(file('src/styles/bindings.css'), 'utf8').matchAll(/--nf-font-\w+: '([^']*)'/g)].map(([, family]) => family);
  assert.deepEqual([...new Set(declared)].sort(), named.sort());
});
