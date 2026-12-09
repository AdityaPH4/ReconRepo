// The page shows the server's figures and never works them out (PUNT 7 Dec 2026: the summary's "Explained excess" and
// "Net unexplained" came from two calculations and disagreed). This config holds just that rule, so the pipeline can
// block on it (pipeline.yml, "Page works out no figures") while the rest of lint stays warning-only.
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export const pageShowsServerFigures = {
  files: ['apps/web/**/*.{ts,tsx}'],
  rules: {
    'no-restricted-imports': [
      'error',
      {
        paths: [
          { name: '@toit/recon-core', message: 'The page imports only @toit/recon-core/display (types, labels, formatting); reconciliation runs on the server.' },
          { name: '@toit/mpr-core', message: 'No MPR logic in the page: the server sends every figure it shows.' },
        ],
        patterns: [{ group: ['@toit/mpr-core/*', '@toit/recon-core/*', '!@toit/recon-core/display'], message: 'The page imports only @toit/recon-core/display.' }],
      },
    ],
    'no-restricted-syntax': [
      'error',
      {
        selector: "CallExpression[callee.property.name='reduce']",
        message: 'Totals are worked out on the server: send the figure in the API reply instead of adding it up on the page.',
      },
      {
        selector: "CallExpression[callee.object.name='Math'][callee.property.name='abs'] > BinaryExpression[operator='-']",
        message: 'Comparing amounts is the server’s job: send the result (a status, a flag or the difference itself).',
      },
    ],
  },
};

export default defineConfig(
  globalIgnores(['**/dist/', '**/.next/', '**/next-env.d.ts']),
  // The parser for TSX, and the hooks plugin only so the page's existing `react-hooks/...` disable comments resolve.
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { 'react-hooks': reactHooks },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
  pageShowsServerFigures,
);
