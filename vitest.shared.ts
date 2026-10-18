import { basename, join } from 'node:path';
import { defineConfig } from 'vitest/config';

const COVERAGE_THRESHOLD = 80;
const REQUIRED_SERVICE_VARS = [
  'DATABASE_URL',
  'TEMPORAL_TEST_SERVER',
  // Object store of the shared-folder end-to-end tests (platform-api).
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
];

// Fail closed: when integration services are required, a missing one must not silently skip tests.
if (process.env['REQUIRE_INTEGRATION_SERVICES'] === '1') {
  const missing = REQUIRED_SERVICE_VARS.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`REQUIRE_INTEGRATION_SERVICES=1 but these are unset: ${missing.join(', ')}`);
  }
}

const reportDir = process.env['VITEST_REPORT_DIR'];
/** JSON report options, only when VITEST_REPORT_DIR is set. */
const reportOptions = reportDir
  ? {
      reporters: ['default', 'json'],
      outputFile: { json: join(reportDir, `${basename(process.cwd())}.json`) },
    }
  : {};

/** Shared Vitest config for backend Node packages. */
export default defineConfig({
  resolve: { conditions: ['development'] },
  test: {
    environment: 'node',
    ...reportOptions,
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
