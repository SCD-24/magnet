import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const MAX_LINES = 400;
const MAX_LINES_PER_FUNCTION = 50;
const MAX_LINES_PER_TSX_FUNCTION = 65;
const MAX_DEPTH = 3;

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/target/**',
      '**/src/gen/**',
      '**/node_modules/**',
      'docs/**',
      '.forestree/**',
      '**/playwright-report/**',
      '**/test-results/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      'max-lines': ['error', { max: MAX_LINES }],
      'max-lines-per-function': [
        'error',
        { max: MAX_LINES_PER_FUNCTION, skipBlankLines: true, skipComments: true },
      ],
      'max-depth': ['error', MAX_DEPTH],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-magic-numbers': ['error', { ignore: [0, 1, -1] }],
    },
  },
  {
    files: ['services/*/src/**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '\\.\\./(?!\\.\\.?/|src/)[^/]+/src/',
              message: "Shipped code must not import another service's src; use its package entry.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.tsx'],
    rules: {
      'max-lines-per-function': [
        'error',
        { max: MAX_LINES_PER_TSX_FUNCTION, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  {
    files: ['**/*.test.*', '**/*-harness.ts', '**/e2e/**/*.spec.ts'],
    rules: {
      'no-magic-numbers': 'off',
      'max-lines-per-function': 'off',
    },
  },
);
