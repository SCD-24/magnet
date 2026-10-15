const MIN_PER_HOUR = 60;
const MIN_PER_DAY = 1440;
const MS_PER_MIN = 60_000;
const DEFAULT_TIMEZONE = 'UTC';

/** Quiet-hours settings of a notification route. */
export interface QuietWindow {
  quietStartMin?: number;
  quietEndMin?: number;
  timezone: string;
}

const MS_PER_SEC = 1000;
const HOURS_PER_DAY = MIN_PER_DAY / MIN_PER_HOUR;
const MAX_CORRECTIONS = 2;
const HALVES = 2;

function formatter(
  timezone: string,
  options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      ...options,
      timeZone: timezone === '' ? DEFAULT_TIMEZONE : timezone,
    });
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: DEFAULT_TIMEZONE });
  }
}

/**
 * Minutes since local midnight at an instant (invalid timezones fall back to UTC).
 * @param nowMs - epoch milliseconds.
 * @param timezone - IANA timezone name.
 */
export function localMinutes(nowMs: number, timezone: string): number {
  const parts = formatter(timezone).formatToParts(new Date(nowMs));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (get('hour') % (MIN_PER_DAY / MIN_PER_HOUR)) * MIN_PER_HOUR + get('minute');
}

const FULL_OPTIONS = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
} as const;

/** UTC offset (ms) of a timezone at an instant, derived from Intl. */
function offsetMs(instantMs: number, timezone: string): number {
  const parts = formatter(timezone, FULL_OPTIONS).formatToParts(new Date(instantMs));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const local = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % HOURS_PER_DAY,
    get('minute'),
    get('second'),
  );
  return local - Math.floor(instantMs / MS_PER_SEC) * MS_PER_SEC;
}

/**
 * Whether a minute-of-day is inside the quiet window (inclusive start..end, may cross midnight).
 * @param minute - minutes since local midnight.
 * @param start - window start minute.
 * @param end - window end minute.
 */
export function isQuiet(minute: number, start: number, end: number): boolean {
  return start <= end ? minute >= start && minute <= end : minute >= start || minute <= end;
}

/**
 * Milliseconds until quiet hours end (the minute after the end minute); 0 when not quiet.
 * @param nowMs - epoch milliseconds (workflow time).
 * @param window - quiet-hours settings.
 */
export function quietDelayMs(nowMs: number, window: QuietWindow): number {
  const { quietStartMin: start, quietEndMin: end } = window;
  if (start === undefined || end === undefined) return 0;
  const minute = localMinutes(nowMs, window.timezone);
  if (!isQuiet(minute, start, end)) return 0;
  const remaining = (end + 1 - minute + MIN_PER_DAY) % MIN_PER_DAY;
  const naive =
    nowMs - (nowMs % MS_PER_MIN) + (remaining === 0 ? MIN_PER_DAY : remaining) * MS_PER_MIN;
  return Math.max(0, correctForOffset(nowMs, naive, window.timezone) - nowMs);
}

/** Shift a naive target by the UTC-offset change between now and the candidate (DST-safe). */
function correctForOffset(nowMs: number, naive: number, timezone: string): number {
  const nowOffset = offsetMs(nowMs, timezone);
  const wantLocal = naive + nowOffset;
  let candidate = naive;
  for (let i = 0; i < MAX_CORRECTIONS; i += 1) {
    const next = wantLocal - offsetMs(candidate, timezone);
    if (next === candidate) break;
    candidate = next;
  }
  const other = wantLocal - offsetMs(candidate, timezone);
  if (other === candidate) return candidate;
  // Not converged: the wanted local time falls in a spring-forward gap. Resolve to the first
  // instant whose local time is at or after it.
  let lo = Math.min(candidate, other);
  let hi = Math.max(candidate, other);
  for (;;) {
    const mid = lo + Math.floor((hi - lo) / MS_PER_MIN / HALVES) * MS_PER_MIN;
    if (mid === lo) return hi;
    if (mid + offsetMs(mid, timezone) >= wantLocal) hi = mid;
    else lo = mid;
  }
}
