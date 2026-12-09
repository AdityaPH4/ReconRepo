// Lint is a warning-only check in CI (.github/workflows/pipeline.yml); the website build skips it (next.config.mjs).
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { pageShowsServerFigures } from './eslint.page-figures.config.mjs';

export default defineConfig(
  globalIgnores(['**/dist/', '**/.next/', 'data/', '**/next-env.d.ts']),
  tseslint.configs.recommended,
  {
    // Just the two classic hook rules the web code's existing eslint-disable comments refer to.
    plugins: { 'react-hooks': reactHooks },
    rules: { 'react-hooks/rules-of-hooks': 'error', 'react-hooks/exhaustive-deps': 'warn' },
  },
  // Also run on its own, blocking, in the pipeline — see that file.
  pageShowsServerFigures,
);
