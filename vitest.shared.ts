import { defineConfig } from 'vitest/config';

const COVERAGE_THRESHOLD = 80;

/** Shared Vitest config for backend Node packages. */
export default defineConfig({
  resolve: { conditions: ['development'] },
  test: {
    environment: 'node',
    coverage: {
      provider: 'v8',
      thresholds: {
        lines: COVERAGE_THRESHOLD,
        functions: COVERAGE_THRESHOLD,
        branches: COVERAGE_THRESHOLD,
        statements: COVERAGE_THRESHOLD,
      },
    },
  },
});
