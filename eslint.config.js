import js from '@eslint/js';
import jsdoc from 'eslint-plugin-jsdoc';
import tseslint from 'typescript-eslint';

const MAX_LINES = 400;
const MAX_LINES_PER_FUNCTION = 25;
const MAX_DEPTH = 3;

/** Shared flat config; packages may spread this array into their own config. */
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
    plugins: { jsdoc },
    rules: {
      'jsdoc/require-jsdoc': [
        'error',
        {
          publicOnly: true,
          require: { FunctionDeclaration: true },
          contexts: [
            'ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression',
            'ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > FunctionExpression',
            'ExportDefaultDeclaration > ArrowFunctionExpression',
            'ExportDefaultDeclaration > FunctionExpression',
            'ExportDefaultDeclaration > FunctionDeclaration',
          ],
        },
      ],
      'max-lines': ['error', { max: MAX_LINES }],
      'max-lines-per-function': [
        'error',
        { max: MAX_LINES_PER_FUNCTION, skipBlankLines: true, skipComments: true },
      ],
      'max-depth': ['error', MAX_DEPTH],
      'no-magic-numbers': ['error', { ignore: [0, 1, -1] }],
    },
  },
  {
    // Shipped service code must not reach into another service's src; cross-service
    // wiring belongs in test-only files (excluded from each service build).
    files: ['services/*/src/**/*.{ts,tsx,js,mjs,cjs}'],
    ignores: [
      '**/*.test.*',
      '**/*-harness.ts',
      '**/*.e2e.*',
      '**/*-e2e-kit.ts',
      '**/test-helpers.ts',
      '**/test-support.ts',
    ],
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
    files: ['**/*.test.*', '**/*-harness.ts', '**/e2e/**/*.spec.ts'],
    rules: {
      'no-magic-numbers': 'off',
      'max-lines-per-function': 'off',
      'jsdoc/require-jsdoc': 'off',
    },
  },
);
