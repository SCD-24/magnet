import { CronExpressionParser } from 'cron-parser';

export const DEFAULT_CRON_TZ = 'UTC';

const TZ_PREFIX = /^CRON_TZ=(?<tz>\S+)\s+(?<expr>\S.*)$/;

export function parseSchedule(schedule: string): { expression: string; tz: string } {
  const m = TZ_PREFIX.exec(schedule.trim());
  const tz = m?.groups?.tz ?? DEFAULT_CRON_TZ;
  const expression = (m?.groups?.expr ?? schedule).trim();
  if (expression === '') throw new Error('empty cron expression');
  new Intl.DateTimeFormat('en-US', { timeZone: tz });
  CronExpressionParser.parse(expression, { tz });
  return { expression, tz };
}

export function nextFireAt(schedule: string, from: Date): Date {
  const { expression, tz } = parseSchedule(schedule);
  return CronExpressionParser.parse(expression, { tz, currentDate: from }).next().toDate();
}
