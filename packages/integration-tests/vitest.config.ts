import { defineConfig, mergeConfig } from 'vitest/config';
import shared from '../../vitest.shared.js';

// DB tests share one database and routines tests prune triggers globally, so files run serially.
export default mergeConfig(shared, defineConfig({ test: { fileParallelism: false } }));
