import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      'research/**',
      'docs/**',
      'node_modules/**',
      '.claude/**',
      '**/.data/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      eqeqeq: ['error', 'always'],
    },
  },
  { files: ['apps/backoffice/**/*.{ts,tsx}'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['apps/field/**/*.{ts,tsx}'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['apps/storefront/**/*.{ts,tsx}'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['apps/field/public/sw.js'], languageOptions: { globals: { ...globals.serviceworker } } },
  { files: ['apps/store/**/*.{ts,tsx}'], languageOptions: { globals: { ...globals.browser } } },
  { files: ['apps/store/public/sw.js'], languageOptions: { globals: { ...globals.serviceworker } } },
  // k6 load scripts run in k6's JavaScript runtime, not Node; the perf seed and runners are CLI tools.
  {
    files: ['perf/**/*.js'],
    languageOptions: {
      globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly', open: 'readonly' },
    },
  },
  { files: ['perf/**/*.{ts,js,mjs}'], rules: { 'no-console': 'off' } },
  // Process entry points and CLI tools may print to stdout.
  { files: ['apps/api/src/main.ts', 'tools/**/*.mjs'], rules: { 'no-console': 'off' } },
  // Nest resolves constructor injections from emitted metadata, so those imports must stay value imports.
  { files: ['apps/api/src/**/*.ts'], rules: { '@typescript-eslint/consistent-type-imports': 'off' } },
);
