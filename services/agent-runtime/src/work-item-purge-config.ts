import { z } from 'zod';
import type { Config } from './config.js';

export const DEFAULT_RETENTION_DAYS = 30;

export const MIN_RETENTION_DAYS = 30;

export const DEFAULT_INTERVAL_MINUTES = 60;

export interface WorkItemPurgeSettings {
  enabled: boolean;
  intervalMinutes: number;
  retentionDays: number;
}

export const DEFAULT_PURGE_SETTINGS: WorkItemPurgeSettings = {
  enabled: true,
  intervalMinutes: DEFAULT_INTERVAL_MINUTES,
  retentionDays: DEFAULT_RETENTION_DAYS,
};

function killSwitch(v: unknown): unknown {
  if (v === undefined) return 'on';
  if (typeof v !== 'string') return v;
  const value = v.trim().toLowerCase();
  if (value === '' || value === 'true' || value === '1') return 'on';
  return value === 'false' || value === '0' ? 'off' : 'invalid';
}

export const workItemPurgeShape = {
  WORK_ITEM_PURGE_ENABLED: z.preprocess(killSwitch, z.enum(['on', 'off', 'invalid'])),
  WORK_ITEM_PURGE_INTERVAL_MINUTES: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_INTERVAL_MINUTES),
  WORK_ITEM_PURGE_RETENTION_DAYS: z.coerce
    .number()
    .int()
    .min(MIN_RETENTION_DAYS)
    .default(DEFAULT_RETENTION_DAYS),
};

export function workItemPurgeWarning(config: Config): string | undefined {
  return config.WORK_ITEM_PURGE_ENABLED === 'invalid'
    ? 'WORK_ITEM_PURGE_ENABLED is not one of true, 1, false or 0: the done work-item purge is off'
    : undefined;
}

export function workItemPurgeSettings(config: Config): WorkItemPurgeSettings {
  return {
    enabled: config.WORK_ITEM_PURGE_ENABLED === 'on',
    intervalMinutes: config.WORK_ITEM_PURGE_INTERVAL_MINUTES,
    retentionDays: config.WORK_ITEM_PURGE_RETENTION_DAYS,
  };
}
