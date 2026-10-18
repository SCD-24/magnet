import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { WorkerOptions } from '@temporalio/worker';

/** Webpack configuration Temporal hands to webpackConfigHook. */
type WebpackConfig = Parameters<
  NonNullable<NonNullable<WorkerOptions['bundlerOptions']>['webpackConfigHook']>
>[0];

/** Condition Temporal's webpack (mode: development) adds, which maps @magnet/* to unbuilt src/*.ts. */
const DEVELOPMENT_CONDITION = 'development';

/**
 * Webpack's web-target conditions (minus `development`) plus `import`/`require`/`module`: once
 * `conditionNames` is set explicitly, CommonJS requires of dual packages (`long`, `ms`) no longer
 * pick up their `require` condition on their own.
 */
const DEFAULT_CONDITIONS = ['webpack', 'browser', 'import', 'require', 'module'];

/**
 * Make the workflow bundle resolve `@magnet/*` package exports to their compiled `dist`. Temporal
 * bundles in webpack `development` mode, which turns on the `development` export condition and
 * points packages at `src/*.ts`; a built image has no `src`, so the bundle (and the worker) failed.
 * @param config - webpack configuration Temporal built for the workflow bundle.
 * @returns the configuration with the `development` condition removed.
 */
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

/** Bundler options shared by the production worker and the regression test. */
export interface WorkflowBundlerOptions {
  webpackConfigHook?: (config: WebpackConfig) => WebpackConfig;
}

/**
 * Bundler options for a workflow entry. Compiled `.js` entries (a built image, no `src`) must not
 * use the `development` condition; the `.ts` entry under tsx keeps it so packages resolve to src.
 * @param entry - path of the workflow bundle entry.
 */
export function workflowBundlerOptions(entry: string): WorkflowBundlerOptions {
  return entry.endsWith('.js') ? { webpackConfigHook: withoutDevelopmentCondition } : {};
}

/** Resolve the workflow bundle entry: compiled .js, or the .ts source under tsx. */
export function workflowsPath(): string {
  const js = fileURLToPath(new URL('./workflows/task-workflow.js', import.meta.url));
  return existsSync(js)
    ? js
    : fileURLToPath(new URL('./workflows/task-workflow.ts', import.meta.url));
}
