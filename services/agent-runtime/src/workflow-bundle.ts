import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { WorkerOptions } from '@temporalio/worker';

type WebpackConfig = Parameters<
  NonNullable<NonNullable<WorkerOptions['bundlerOptions']>['webpackConfigHook']>
>[0];

const DEVELOPMENT_CONDITION = 'development';

const DEFAULT_CONDITIONS = ['webpack', 'browser', 'import', 'require', 'module'];

export function withoutDevelopmentCondition(config: WebpackConfig): WebpackConfig {
  const names = config.resolve?.conditionNames ?? DEFAULT_CONDITIONS;
  return {
    ...config,
    resolve: {
      ...config.resolve,
      conditionNames: ['production', ...names.filter((n) => n !== DEVELOPMENT_CONDITION)],
    },
  };
}

export interface WorkflowBundlerOptions {
  webpackConfigHook?: (config: WebpackConfig) => WebpackConfig;
}

export function workflowBundlerOptions(entry: string): WorkflowBundlerOptions {
  return entry.endsWith('.js') ? { webpackConfigHook: withoutDevelopmentCondition } : {};
}

export function workflowsPath(): string {
  const js = fileURLToPath(new URL('./workflows/task-workflow.js', import.meta.url));
  return existsSync(js)
    ? js
    : fileURLToPath(new URL('./workflows/task-workflow.ts', import.meta.url));
}
