const FIELD_COUNT = 5;
const MINUTE_MAX = 59;
const HOUR_MAX = 23;
const MONTH_DAY_MAX = 31;
const WEEKDAY_MAX = 7;
const SUNDAY_ALIAS = 7;
const PAD_WIDTH = 2;
const SHORT_NAME_LENGTH = 3;
const DECIMAL = 10;
const HUNDRED = 100;
const TEEN_MIN = 11;
const TEEN_MAX = 13;
const UTC = 'UTC';
const LOCALE = 'en-GB';
const WEEKDAYS_KEY = '1,2,3,4,5';
const WEEKEND_KEY = '0,6';
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SUFFIXES: Record<number, string> = { 1: 'st', 2: 'nd', 3: 'rd' };

type Fields = [string, string, string, string, string];

function pad(value: number): string {
  return String(value).padStart(PAD_WIDTH, '0');
}

/** A one- or two-digit number within [min, max], else null. */
function int(text: string, max: number, min = 0): number | null {
  if (!/^\d{1,2}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

/** N of an every-N step field (star, slash, N), else null. */
function step(text: string, max: number): number | null {
  const match = /^\*\/(\d{1,2})$/.exec(text);
  return match ? int(match[1] ?? '', max, 1) : null;
}

function clock(min: string, hour: string): string | null {
  const minute = int(min, MINUTE_MAX);
  const hours = int(hour, HOUR_MAX);
  return minute === null || hours === null ? null : `${pad(hours)}:${pad(minute)}`;
}

function hourly(min: string): string | null {
  const minute = int(min, MINUTE_MAX);
  if (minute === null) return null;
  return minute === 0 ? 'Every hour' : `Every hour at :${pad(minute)}`;
}

/** Minute and hour intervals; null when the fields are not one of them. */
function recurring(min: string, hour: string): string | null {
  if (min === '*' && hour === '*') return 'Every minute';
  const minutes = step(min, MINUTE_MAX);
  if (hour === '*' && minutes !== null) {
    return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`;
  }
  if (hour === '*') return hourly(min);
  const hours = step(hour, HOUR_MAX);
  if (min !== '0' || hours === null) return null;
  return hours === 1 ? 'Every hour' : `Every ${hours} hours`;
}

function expandDays(part: string): number[] | null {
  const match = /^(\d)(?:-(\d))?$/.exec(part);
  if (!match) return null;
  const [, first = '', last = first] = match;
  const from = int(first, WEEKDAY_MAX);
  const to = int(last, WEEKDAY_MAX);
  if (from === null || to === null || to < from) return null;
  return Array.from({ length: to - from + 1 }, (_, i) => (from + i) % SUNDAY_ALIAS);
}

/** Sorted distinct weekday numbers (0 = Sunday) of a day-of-week field. */
function weekdays(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const expanded = expandDays(part);
    if (!expanded) return null;
    expanded.forEach((day) => days.add(day));
  }
  return [...days].sort((a, b) => a - b);
}

function dayPhrase(days: number[]): string {
  const key = days.join(',');
  if (key === WEEKDAYS_KEY) return 'Weekdays';
  if (key === WEEKEND_KEY) return 'Weekends';
  if (days.length === DAY_NAMES.length) return 'Every day';
  const names = days.map((day) => (DAY_NAMES[day] ?? '').slice(0, SHORT_NAME_LENGTH));
  if (names.length === 1) return `Every ${DAY_NAMES[days[0] ?? 0] ?? ''}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
}

function ordinal(day: number): string {
  const teen = day % HUNDRED >= TEEN_MIN && day % HUNDRED <= TEEN_MAX;
  return `${day}${teen ? 'th' : (SUFFIXES[day % DECIMAL] ?? 'th')}`;
}

function onWeekdays(dow: string, at: string): string | null {
  const days = weekdays(dow);
  return days && `${dayPhrase(days)} at ${at}`;
}

function onMonthDay(dom: string, dow: string, at: string): string | null {
  const day = int(dom, MONTH_DAY_MAX, 1);
  return day === null || dow !== '*' ? null : `Monthly on the ${ordinal(day)} at ${at}`;
}

function describe([min, hour, dom, month, dow]: Fields): string | null {
  if (month !== '*') return null;
  const at = clock(min, hour);
  if (dom === '*' && dow === '*') return recurring(min, hour) ?? (at && `Every day at ${at}`);
  if (at === null) return null;
  return dom === '*' ? onWeekdays(dow, at) : onMonthDay(dom, dow, at);
}

/**
 * Describes a five-field cron expression in plain English; unsupported or invalid expressions come
 * back unchanged.
 * @param cron - the cron expression.
 * @returns for example "Every day at 09:00", "Weekdays at 08:30" or the raw cron.
 */
export function scheduleText(cron: string): string {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== FIELD_COUNT) return cron;
  return describe(fields as Fields) ?? cron;
}

/**
 * The timezone to display: the given IANA name, or UTC when it is not recognised.
 * @param timezone - IANA timezone name.
 * @returns a valid timezone name.
 */
export function timezoneLabel(timezone: string): string {
  try {
    new Intl.DateTimeFormat(LOCALE, { timeZone: timezone });
    return timezone;
  } catch {
    return UTC;
  }
}

/**
 * Formats an instant in a routine's timezone, for example "Mon 9 Jun, 09:00".
 * @param iso - ISO timestamp.
 * @param timezone - IANA timezone name; UTC is used when it is not recognised.
 * @returns the formatted time, or `iso` unchanged when it is not a date.
 */
export function formatNextFire(iso: string, timezone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const format = new Intl.DateTimeFormat(LOCALE, {
    timeZone: timezoneLabel(timezone),
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(format.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.weekday} ${parts.day} ${parts.month}, ${parts.hour}:${parts.minute}`;
}
