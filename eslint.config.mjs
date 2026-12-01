// Lint is a warning-only check in CI (.github/workflows/pipeline.yml); the website build skips it (next.config.mjs).
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['**/dist/', '**/.next/', 'data/', '**/next-env.d.ts']),
  tseslint.configs.recommended,
);
