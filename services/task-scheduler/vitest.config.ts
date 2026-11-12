import { defineConfig, mergeConfig } from 'vitest/config';
import shared, { serialFileOptions } from '../../vitest.shared.js';

// DB-gated tests share one database and syncTriggers prunes globally: run files serially.
export default mergeConfig(shared, defineConfig({ test: serialFileOptions() }));
