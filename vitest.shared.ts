import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const COVERAGE_THRESHOLD = 80;
const REQUIRED_SERVICE_VARS = [
  'DATABASE_URL',
  'TEMPORAL_TEST_SERVER',
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
];

if (process.env['REQUIRE_INTEGRATION_SERVICES'] === '1') {
  const missing = REQUIRED_SERVICE_VARS.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`REQUIRE_INTEGRATION_SERVICES=1 but these are unset: ${missing.join(', ')}`);
  }
}

export const INTEGRATION_TEST_GLOBS = [
  '**/*.db.test.ts',
  '**/*.temporal.test.ts',
  '**/spire-delegated.test.ts',
  '**/agent-guard-e2e.test.ts',
];

export const LOCAL_TEST_GLOBS = ['**/*.local.test.ts'];

const TEST_DB_GUARD = fileURLToPath(new URL('./scripts/test-db-guard.mjs', import.meta.url));

const suite = process.env['VITEST_SUITE'] ?? 'unit';
if (suite !== 'unit' && suite !== 'integration' && suite !== 'local') {
  throw new Error(`VITEST_SUITE must be 'unit', 'integration' or 'local', got '${suite}'`);
}
const suiteOptions = {
  unit: { exclude: [...configDefaults.exclude, ...INTEGRATION_TEST_GLOBS, ...LOCAL_TEST_GLOBS] },
  integration: {
    include: INTEGRATION_TEST_GLOBS,
    exclude: [...configDefaults.exclude, ...LOCAL_TEST_GLOBS],
    passWithNoTests: true,
    setupFiles: [TEST_DB_GUARD],
  },
  local: { include: LOCAL_TEST_GLOBS },
}[suite];

const reportDir = process.env['VITEST_REPORT_DIR'];
const reportOptions = reportDir
  ? {
      reporters: ['default', 'json'],
      outputFile: { json: join(reportDir, `${basename(process.cwd())}.json`) },
    }
  : {};

const workerCap = process.env['TEST_MAX_WORKERS'] || '25%';
const maxWorkers = workerCap.endsWith('%')
  ? workerCap
  : Math.max(1, Math.floor(Number(workerCap)) || 1);

export function serialFileOptions(): { fileParallelism: false } {
  delete process.env['VITEST_MAX_WORKERS'];
  return { fileParallelism: false };
}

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
