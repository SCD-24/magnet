import { defineConfig, mergeConfig } from 'vitest/config';
import shared, { serialFileOptions } from '../../vitest.shared.js';

const serialFiles = Boolean(process.env['SHARED_FILES_S3_ENDPOINT']);

export default mergeConfig(
  shared,
  defineConfig({ test: { ...(serialFiles ? serialFileOptions() : {}) } }),
);
