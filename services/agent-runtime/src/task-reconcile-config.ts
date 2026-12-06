import { z } from 'zod';
import type { Config } from './config.js';

/** What the reconciler does with a task row whose workflow ended without closing it. */
export type TaskReconcileMode = 'off' | 'log' | 'close';

/** The default pause between passes, minutes. */
export const DEFAULT_RECONCILE_INTERVAL_MINUTES = 15;

/**
 * The default age, minutes, a task must have before the reconciler looks at it, so a workflow that
 * only just started (or whose Temporal state lags) is never touched.
 */
export const DEFAULT_RECONCILE_MIN_AGE_MINUTES = 15;

/** The shortest minimum age the reconciler admits, minutes. */
export const MIN_RECONCILE_AGE_MINUTES = 5;

/** Settings of the reconciler (TASK_RECONCILE_* in the deployment). */
export interface TaskReconcileSettings {
  /** `off` starts no timer; `log` only reports what `close` would do; `close` records it. */
  mode: TaskReconcileMode;
  /** Pause between passes, minutes (>= 1). */
  intervalMinutes: number;
  /** Minimum task age, minutes (>= 5). */
  minAgeMinutes: number;
}

/** The defaults: log only, every 15 minutes, tasks at least 15 minutes old. */
export const DEFAULT_RECONCILE_SETTINGS: TaskReconcileSettings = {
  mode: 'log',
  intervalMinutes: DEFAULT_RECONCILE_INTERVAL_MINUTES,
  minAgeMinutes: DEFAULT_RECONCILE_MIN_AGE_MINUTES,
};

/**
 * Reads TASK_RECONCILE_MODE: `log` when unset or empty; `off`, `log` or `close` (trimmed, any
 * case) as given; `invalid` (treated as off) for anything else, so a typo never turns closing on.
 * @param v - the raw value.
 */
function modeSetting(v: unknown): unknown {
  if (v === undefined) return 'log';
  if (typeof v !== 'string') return v;
  const value = v.trim().toLowerCase();
  if (value === '') return 'log';
  return value === 'off' || value === 'log' || value === 'close' ? value : 'invalid';
}

/** The TASK_RECONCILE_* keys of the agent-runtime environment schema. */
export const taskReconcileShape = {
  /**
   * Mode of the reconciler of unfinished task rows whose workflow is closed (#1476). `log` when
   * unset or empty: it reports the rows it would close and writes nothing. `close` records
   * task.cancelled and sets status 'cancelled' for a workflow that is Cancelled or Terminated (a workflow Temporal does not know is only logged).
   * `off` starts no timer. Any other value is off and startRuntime logs a warning (see
   * {@link taskReconcileWarning}).
   */
  TASK_RECONCILE_MODE: z.preprocess(modeSetting, z.enum(['off', 'log', 'close', 'invalid'])),
  /** Minutes between reconcile passes. */
  TASK_RECONCILE_INTERVAL_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_RECONCILE_INTERVAL_MINUTES),
  /** Minutes a task must be old before the reconciler looks at it (at least 5). */
  TASK_RECONCILE_MIN_AGE_MINUTES: z.coerce
    .number()
    .int()
    .min(MIN_RECONCILE_AGE_MINUTES)
    .default(DEFAULT_RECONCILE_MIN_AGE_MINUTES),
};

/**
 * The startup warning for a TASK_RECONCILE_MODE value that is none of off, log or close.
 * @param config - parsed configuration.
 * @returns the message, or undefined when the value was recognised.
 */
export function taskReconcileWarning(config: Config): string | undefined {
  return config.TASK_RECONCILE_MODE === 'invalid'
    ? 'TASK_RECONCILE_MODE is not one of off, log or close: the stuck-task reconciler is off'
    : undefined;
}

/**
 * The reconciler settings from configuration.
 * @param config - parsed configuration.
 */
export function taskReconcileSettings(config: Config): TaskReconcileSettings {
  return {
    mode: config.TASK_RECONCILE_MODE === 'invalid' ? 'off' : config.TASK_RECONCILE_MODE,
    intervalMinutes: config.TASK_RECONCILE_INTERVAL_MINUTES,
    minAgeMinutes: config.TASK_RECONCILE_MIN_AGE_MINUTES,
  };
}
