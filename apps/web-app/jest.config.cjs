/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'jsdom',
  // Per-test budget: multi-step App flows exceed the 5s default under full-suite CPU load.
  testTimeout: 20000,
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  testMatch: ['<rootDir>/src/**/*.test.{ts,tsx}'],
  // The contract's dist/ is not built; load its browser-safe source entry directly.
  // Its index.ts imports './model-selection.js', so strip relative .js suffixes.
  moduleNameMapper: {
    '^@magnet/api-contract$': '<rootDir>/../../packages/api-contract/src/index.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: {
          jsx: 'react-jsx',
          module: 'commonjs',
          moduleResolution: 'node10',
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
