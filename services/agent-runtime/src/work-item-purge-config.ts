import { z } from 'zod';
import type { Config } from './config.js';

/** The default retention, days: a done work item is deleted this long after it was done (ADR 0003 WP6). */
export const DEFAULT_RETENTION_DAYS = 30;

/**
 * The shortest retention the database admits, days: the done_sweep_read policy (0285) shows the
 * lister nothing younger, so a shorter setting would silently purge nothing.
 */
export const MIN_RETENTION_DAYS = 30;

/** The default pause between passes, minutes. */
export const DEFAULT_INTERVAL_MINUTES = 60;

/** Settings of the purge (WORK_ITEM_PURGE_* in the deployment). */
export interface WorkItemPurgeSettings {
  /** Kill switch: false starts no timer. */
  enabled: boolean;
  /** Pause between passes, minutes (>= 1). */
  intervalMinutes: number;
  /** Days after done_at that a done item is deleted (>= MIN_RETENTION_DAYS). */
  retentionDays: number;
}

/** The defaults: on, hourly, 30 days. */
export const DEFAULT_PURGE_SETTINGS: WorkItemPurgeSettings = {
  enabled: true,
  intervalMinutes: DEFAULT_INTERVAL_MINUTES,
  retentionDays: DEFAULT_RETENTION_DAYS,
};

/**
 * Reads WORK_ITEM_PURGE_ENABLED: 'on' when unset, empty, 'true' or '1'; 'off' for 'false' or '0';
 * 'invalid' (treated as off) for anything else.
 * @param v - the raw value.
 */
function killSwitch(v: unknown): unknown {
  if (v === undefined) return 'on';
  if (typeof v !== 'string') return v;
  const value = v.trim().toLowerCase();
  if (value === '' || value === 'true' || value === '1') return 'on';
  return value === 'false' || value === '0' ? 'off' : 'invalid';
}

/** The WORK_ITEM_PURGE_* keys of the agent-runtime environment schema. */
export const workItemPurgeShape = {
  /**
   * Kill switch of the purge of done work items (ADR 0003 WP6). On by default: unset, empty,
   * 'true' or '1' is on; 'false' or '0' is off; any other value is off and startRuntime logs a
   * warning (see {@link workItemPurgeWarning}), so a typo never leaves a delete running.
   */
  WORK_ITEM_PURGE_ENABLED: z.preprocess(killSwitch, z.enum(['on', 'off', 'invalid'])),
  /** Minutes between purge passes. */
  WORK_ITEM_PURGE_INTERVAL_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_INTERVAL_MINUTES),
  /**
   * Days after done_at that a done work item is deleted. At least 30: the database shows the
   * purge nothing younger (migration 0285), so a lower value would be refused, not honoured.
   */
  WORK_ITEM_PURGE_RETENTION_DAYS: z.coerce
    .number()
    .int()
    .min(MIN_RETENTION_DAYS)
    .default(DEFAULT_RETENTION_DAYS),
};

/**
 * The startup warning for a WORK_ITEM_PURGE_ENABLED value that is none of true, 1, false or 0.
 * @param config - parsed configuration.
 * @returns the message, or undefined when the value was recognised.
 */
export function workItemPurgeWarning(config: Config): string | undefined {
  return config.WORK_ITEM_PURGE_ENABLED === 'invalid'
    ? 'WORK_ITEM_PURGE_ENABLED is not one of true, 1, false or 0: the done work-item purge is off'
    : undefined;
}

/**
 * The done work-item purge settings from configuration.
 * @param config - parsed configuration.
 */
export function workItemPurgeSettings(config: Config): WorkItemPurgeSettings {
  return {
    enabled: config.WORK_ITEM_PURGE_ENABLED === 'on',
    intervalMinutes: config.WORK_ITEM_PURGE_INTERVAL_MINUTES,
    retentionDays: config.WORK_ITEM_PURGE_RETENTION_DAYS,
  };
}
