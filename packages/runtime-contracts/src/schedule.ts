import { CronExpressionParser } from 'cron-parser';

/** Timezone used when a schedule has no `CRON_TZ=` prefix. */
export const DEFAULT_CRON_TZ = 'UTC';

const TZ_PREFIX = /^CRON_TZ=(?<tz>\S+)\s+(?<expr>\S.*)$/;

/**
 * Split a schedule (optional `CRON_TZ=<zone> ` prefix) into expression and timezone, and validate both.
 * @param schedule - cron schedule text.
 * @returns the bare cron expression and its IANA timezone.
 * @throws Error when the expression is empty or the expression or timezone is invalid.
 */
export function parseSchedule(schedule: string): { expression: string; tz: string } {
  const m = TZ_PREFIX.exec(schedule.trim());
  const tz = m?.groups?.tz ?? DEFAULT_CRON_TZ;
  const expression = (m?.groups?.expr ?? schedule).trim();
  if (expression === '') throw new Error('empty cron expression');
  new Intl.DateTimeFormat('en-US', { timeZone: tz });
  CronExpressionParser.parse(expression, { tz });
  return { expression, tz };
}

/**
 * Next fire time of a schedule (optional `CRON_TZ=<zone> ` prefix, UTC default).
 * @param schedule - cron schedule text.
 * @param from - instant to search after.
 * @returns the next fire instant.
 * @throws Error when the schedule is invalid.
 */
export function nextFireAt(schedule: string, from: Date): Date {
  const { expression, tz } = parseSchedule(schedule);
  return CronExpressionParser.parse(expression, { tz, currentDate: from }).next().toDate();
}
