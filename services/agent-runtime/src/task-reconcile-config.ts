import { z } from 'zod';
import type { Config } from './config.js';

export type TaskReconcileMode = 'off' | 'log' | 'close';

export const DEFAULT_RECONCILE_INTERVAL_MINUTES = 15;

export const DEFAULT_RECONCILE_MIN_AGE_MINUTES = 15;

export const MIN_RECONCILE_AGE_MINUTES = 5;

export const DEFAULT_RECONCILE_NOT_FOUND_MIN_AGE_HOURS = 48;

export interface TaskReconcileSettings {
  mode: TaskReconcileMode;
  intervalMinutes: number;
  minAgeMinutes: number;
  notFoundMinAgeHours?: number;
}

export const DEFAULT_RECONCILE_SETTINGS: TaskReconcileSettings = {
  mode: 'log',
  intervalMinutes: DEFAULT_RECONCILE_INTERVAL_MINUTES,
  minAgeMinutes: DEFAULT_RECONCILE_MIN_AGE_MINUTES,
  notFoundMinAgeHours: DEFAULT_RECONCILE_NOT_FOUND_MIN_AGE_HOURS,
};

function modeSetting(v: unknown): unknown {
  if (v === undefined) return 'log';
  if (typeof v !== 'string') return v;
  const value = v.trim().toLowerCase();
  if (value === '') return 'log';
  return value === 'off' || value === 'log' || value === 'close' ? value : 'invalid';
}

export const taskReconcileShape = {
  TASK_RECONCILE_MODE: z.preprocess(modeSetting, z.enum(['off', 'log', 'close', 'invalid'])),
  TASK_RECONCILE_INTERVAL_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_RECONCILE_INTERVAL_MINUTES),
  TASK_RECONCILE_MIN_AGE_MINUTES: z.coerce
    .number()
    .int()
    .min(MIN_RECONCILE_AGE_MINUTES)
    .default(DEFAULT_RECONCILE_MIN_AGE_MINUTES),
  TASK_RECONCILE_NOT_FOUND_MIN_AGE_HOURS: z.coerce
    .number()
    .int()
    .min(0)
    .default(DEFAULT_RECONCILE_NOT_FOUND_MIN_AGE_HOURS),
};

export function taskReconcileWarning(config: Config): string | undefined {
  return config.TASK_RECONCILE_MODE === 'invalid'
    ? 'TASK_RECONCILE_MODE is not one of off, log or close: the stuck-task reconciler is off'
    : undefined;
}

export function taskReconcileSettings(config: Config): TaskReconcileSettings {
  return {
    mode: config.TASK_RECONCILE_MODE === 'invalid' ? 'off' : config.TASK_RECONCILE_MODE,
    intervalMinutes: config.TASK_RECONCILE_INTERVAL_MINUTES,
    minAgeMinutes: config.TASK_RECONCILE_MIN_AGE_MINUTES,
    notFoundMinAgeHours: config.TASK_RECONCILE_NOT_FOUND_MIN_AGE_HOURS,
  };
}
