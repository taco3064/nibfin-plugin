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

test('a light preference gets the light token set, with no attribute or script', () => {
  const tokens = readFileSync(file('src/styles/tokens.css'), 'utf8');
  const properties = (css: string) => [...css.matchAll(/(--nf-[\w-]+):\s*([^;}]+)/g)].map(([, name, value]) => `${name}:${value}`);
  const light = properties(/:root\[data-theme='light'\]\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? '');
  const rule = /@media \(prefers-color-scheme:light\)\{:root\{([^}]*)\}\}/.exec(stylesheet)?.[1] ?? '';
  assert.ok(light.length > 0);
  assert.deepEqual(properties(rule), light);
  assert.match(rule, /;color-scheme:light$/);
});

// Tailwind ties its `dark:` variant to an attribute the pages do not set, so such a utility would
// never apply.
test('no page uses a dark: utility', () => {
  assert.doesNotMatch(stylesheet, /data-theme=["']?dark/);
});
