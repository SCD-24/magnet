import { defineConfig, mergeConfig } from 'vitest/config';
import shared, { serialFileOptions } from '../../vitest.shared.js';

// The shared-folder suites pause the one MinIO they all talk to (see the README), so with a real
// object store configured the test files must not overlap.
const serialFiles = Boolean(process.env['SHARED_FILES_S3_ENDPOINT']);

export default mergeConfig(
  shared,
  defineConfig({ test: { ...(serialFiles ? serialFileOptions() : {}) } }),
);
