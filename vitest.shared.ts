import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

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

/** Suites that need real services; excluded from the unit run, the only ones in the integration run. */
export const INTEGRATION_TEST_GLOBS = [
  '**/*.db.test.ts',
  '**/*.temporal.test.ts',
  // Live compose stack (SPIRE); fails, not skips, under REQUIRE_INTEGRATION_SERVICES=1.
  '**/spire-delegated.test.ts',
  // Live compose stack (agent-worker -> Guard with a SPIRE agent SVID); same rule.
  '**/agent-guard-e2e.test.ts',
];

/** Setup file that refuses to run integration suites against a non-`_test` DATABASE_URL. */
const TEST_DB_GUARD = fileURLToPath(new URL('./scripts/test-db-guard.mjs', import.meta.url));

const suite = process.env['VITEST_SUITE'] ?? 'unit';
if (suite !== 'unit' && suite !== 'integration') {
  throw new Error(`VITEST_SUITE must be 'unit' or 'integration', got '${suite}'`);
}
/** Include/exclude options that partition the suites by VITEST_SUITE. */
const suiteOptions =
  suite === 'integration'
    ? { include: INTEGRATION_TEST_GLOBS, passWithNoTests: true, setupFiles: [TEST_DB_GUARD] }
    : { exclude: [...configDefaults.exclude, ...INTEGRATION_TEST_GLOBS] };

const reportDir = process.env['VITEST_REPORT_DIR'];
/** JSON report options, only when VITEST_REPORT_DIR is set. */
const reportOptions = reportDir
  ? {
      reporters: ['default', 'json'],
      outputFile: { json: join(reportDir, `${basename(process.cwd())}.json`) },
    }
  : {};

/** Worker cap per package: a count or a share of the cores, from TEST_MAX_WORKERS (default 25%). */
const workerCap = process.env['TEST_MAX_WORKERS'] || '25%';
/** A plain count below 1 is not a valid worker cap, so it is raised to 1. */
const maxWorkers = workerCap.endsWith('%')
  ? workerCap
  : Math.max(1, Math.floor(Number(workerCap)) || 1);

/**
 * Test options for a package whose test files must not overlap (they share one database or
 * service). Vitest 4 applies VITEST_MAX_WORKERS after `fileParallelism: false` and lets it win,
 * so it is removed here, while the config loads in the same process; maxWorkers then resolves to 1.
 */
export function serialFileOptions(): { fileParallelism: false } {
  delete process.env['VITEST_MAX_WORKERS'];
  return { fileParallelism: false };
}

/** Shared Vitest config for backend Node packages. */
export default defineConfig({
  resolve: { conditions: ['development'] },
  test: {
    environment: 'node',
    maxWorkers,
    ...suiteOptions,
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
