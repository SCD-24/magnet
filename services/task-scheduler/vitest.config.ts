import { defineConfig, mergeConfig } from 'vitest/config';
import shared, { serialFileOptions } from '../../vitest.shared.js';

export default mergeConfig(shared, defineConfig({ test: serialFileOptions() }));
