import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['dist/', '.wrangler/']),
  js.configs.recommended,
  tseslint.configs.strict,
  // ESLint is also the formatter, so layout violations fail the lint run.
  stylistic.configs.customize({
    indent: 2,
    quotes: 'single',
    semi: true,
    braceStyle: '1tbs',
    commaDangle: 'always-multiline',
    arrowParens: true,
  }),
  { rules: { 'max-lines': ['error', { max: 1000 }] } },
);
