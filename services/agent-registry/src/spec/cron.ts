import { CronExpressionParser } from 'cron-parser';

export const DEFAULT_CRON_TZ = 'UTC';

const TZ_PREFIX = /^CRON_TZ=(?<tz>\S+)\s+(?<expr>\S.*)$/;

export interface ParsedCron {
  expression: string;
  tz: string;
}

export function parseCronSchedule(schedule: string): ParsedCron {
  const m = TZ_PREFIX.exec(schedule.trim());
  const tz = m?.groups?.tz ?? DEFAULT_CRON_TZ;
  const expression = (m?.groups?.expr ?? schedule).trim();
  if (expression === '') throw new Error('empty cron expression');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(`invalid timezone ${tz}`);
  }
  CronExpressionParser.parse(expression, { tz });
  return { expression, tz };
}
