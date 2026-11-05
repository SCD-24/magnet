const MS_PER_MINUTE = 60000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/**
 * A moment as words relative to now, such as "in 10 minutes" or "4 minutes ago".
 * @param iso - the moment, as an ISO timestamp.
 * @param now - current time in ms.
 * @returns the words, or null when the timestamp cannot be read.
 */
export function formatRelative(iso: string, now: number): string | null {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const minutes = Math.round((at - now) / MS_PER_MINUTE);
  if (Math.abs(minutes) < MINUTES_PER_HOUR) return formatter.format(minutes, 'minute');
  const hours = Math.round(minutes / MINUTES_PER_HOUR);
  if (Math.abs(hours) < HOURS_PER_DAY) return formatter.format(hours, 'hour');
  return formatter.format(Math.round(hours / HOURS_PER_DAY), 'day');
}
