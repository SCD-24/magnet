/** ESM-only packages (and their ESM-only dependencies) that Jest must transform. */
const ESM_ONLY_PACKAGES = [
  'react-markdown',
  'remark-[^/]+',
  'micromark[^/]*',
  'mdast-[^/]+',
  'hast-[^/]+',
  'unist-[^/]+',
  'estree-[^/]+',
  'vfile[^/]*',
  'unified',
  'devlop',
  'bail',
  'trough',
  'is-plain-obj',
  'decode-named-character-reference',
  'character-entities[^/]*',
  'ccount',
  'escape-string-regexp',
  'comma-separated-tokens',
  'space-separated-tokens',
  'property-information',
  'html-url-attributes',
  'trim-lines',
  'zwitch',
  'longest-streak',
  'markdown-table',
  'stringify-entities',
  'parse-entities',
  'html-void-elements',
  'style-to-[^/]+',
  'inline-style-parser',
].join('|');

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'jsdom',
  // Per-test budget: multi-step App flows exceed the 5s default under full-suite CPU load.
  testTimeout: 20000,
  // Worker cap: a count or a share of the cores, from TEST_MAX_WORKERS (default 25%).
  maxWorkers: process.env.TEST_MAX_WORKERS || '25%',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  // React 19's act() queues a dev-only microtask; faking it would count as a pending timer.
  fakeTimers: { doNotFake: ['queueMicrotask'] },
  testMatch: ['<rootDir>/src/**/*.test.{ts,tsx}', '<rootDir>/e2e/run-shards*.test.ts'],
  // The contract's dist/ is not built; load its browser-safe source entry directly.
  // Its index.ts imports './model-selection.js', so strip relative .js suffixes.
  moduleNameMapper: {
    '^@magnet/api-contract/system-guidance$':
      '<rootDir>/../../packages/api-contract/src/system-guidance.ts',
    '^@magnet/api-contract/agent-templates$':
      '<rootDir>/../../packages/api-contract/src/agent-templates.ts',
    '^@magnet/api-contract/skills$': '<rootDir>/../../packages/api-contract/src/skills.ts',
    '^@magnet/api-contract/setups$': '<rootDir>/../../packages/api-contract/src/setups.ts',
    '^@magnet/api-contract/plan$': '<rootDir>/../../packages/api-contract/src/plan.ts',
    '^@magnet/api-contract/dev-settings$':
      '<rootDir>/../../packages/api-contract/src/dev-settings.ts',
    '^@magnet/api-contract/dev-standards$':
      '<rootDir>/../../packages/api-contract/src/dev-standards.ts',
    '^@magnet/api-contract/plan-view$': '<rootDir>/../../packages/api-contract/src/plan-view.ts',
    '^@magnet/api-contract/retrieval$': '<rootDir>/../../packages/api-contract/src/retrieval.ts',
    '^@magnet/api-contract/tool-catalog$':
      '<rootDir>/../../packages/api-contract/src/tool-catalog.ts',
    '^@magnet/api-contract$': '<rootDir>/../../packages/api-contract/src/index.ts',
    '^@magnet/runtime-contracts$': '<rootDir>/../../packages/runtime-contracts/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  // react-markdown and its unified/micromark/mdast/hast tree ship ESM only; compile them to CJS.
  transformIgnorePatterns: [`node_modules/(?!\\.pnpm/|(?:${ESM_ONLY_PACKAGES})/)`],
  transform: {
    '^.+\\.(m?js|tsx?)$': [
      'ts-jest',
      {
        tsconfig: {
          allowJs: true,
          jsx: 'react-jsx',
          module: 'commonjs',
          moduleResolution: 'bundler',
          // TS 6 requires an explicit rootDir; the repo root covers the packages/*/src moduleNameMapper targets.
          rootDir: require('path').resolve(__dirname, '../..'),
          esModuleInterop: true,
          resolveJsonModule: true,
          skipLibCheck: true,
          strict: true,
          types: ['jest', 'node', '@testing-library/jest-dom'],
        },
      },
    ],
  },
};
