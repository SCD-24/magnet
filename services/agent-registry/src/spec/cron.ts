import { CronExpressionParser } from 'cron-parser';

/** Timezone used when a schedule has no `CRON_TZ=` prefix. */
export const DEFAULT_CRON_TZ = 'UTC';

const TZ_PREFIX = /^CRON_TZ=(?<tz>\S+)\s+(?<expr>\S.*)$/;

/** A parsed cron schedule. */
export interface ParsedCron {
  expression: string;
  tz: string;
}

/**
 * Parse and validate a cron schedule string.
 *
 * Prefix rule (mirrored by the task-scheduler): a schedule may start with
 * `CRON_TZ=<IANA zone> ` (e.g. `CRON_TZ=Europe/Paris 0 9 * * *`) followed by whitespace and
 * the cron expression. Without the prefix the zone is UTC.
 * @param schedule - schedule text, optionally prefixed with CRON_TZ.
 * @returns the bare expression and the timezone.
 * @throws Error when the zone or the expression is invalid.
 */
export function parseCronSchedule(schedule: string): ParsedCron {
  const m = TZ_PREFIX.exec(schedule.trim());
  const tz = m?.groups?.tz ?? DEFAULT_CRON_TZ;
  const expression = (m?.groups?.expr ?? schedule).trim();
  // cron-parser treats an empty expression as a default schedule; reject it instead.
  if (expression === '') throw new Error('empty cron expression');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(`invalid timezone ${tz}`);
  }
  CronExpressionParser.parse(expression, { tz });
  return { expression, tz };
}
