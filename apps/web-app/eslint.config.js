import { createRequire } from 'node:module';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import rootConfig from '../../eslint.config.js';

// eslint-plugin-react's `version: 'detect'` calls context.getFilename(), which ESLint 10 removed.
const reactVersion = createRequire(import.meta.url)('react/package.json').version;

export default [
  ...rootConfig,
  { ignores: ['jest.config.cjs', 'public/**', 'playwright-report/**', 'test-results/**'] },
  {
    // Node-run scripts (no TypeScript parser globals): `pnpm test:e2e:shards`, `test:e2e:visual:docker`.
    files: ['e2e/run-shards.js', 'e2e/run-shards-report.js', 'e2e/run-visual-docker.js'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
  },
  {
    files: ['**/*.tsx'],
    plugins: { react, 'react-hooks': reactHooks, 'jsx-a11y': jsxA11y },
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    settings: { react: { version: reactVersion } },
    rules: {
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat['jsx-runtime'].rules,
      ...reactHooks.configs.recommended.rules,
      // react-hooks 7 compiler rules that flag existing code; off to keep the v5 rule set's strictness.
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/refs': 'off',
      'react-hooks/immutability': 'off',
      'react-hooks/purity': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
      ...jsxA11y.flatConfigs.recommended.rules,
    },
  },
];
