import { defineConfig, mergeConfig } from 'vitest/config';
import shared, { serialFileOptions } from '../../vitest.shared.js';

// DB tests share one database and routines tests prune triggers globally, so files run serially.
export default mergeConfig(shared, defineConfig({ test: serialFileOptions() }));
