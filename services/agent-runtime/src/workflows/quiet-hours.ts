const MIN_PER_HOUR = 60;
const MIN_PER_DAY = 1440;
const MS_PER_MIN = 60_000;
const DEFAULT_TIMEZONE = 'UTC';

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

export function isQuiet(minute: number, start: number, end: number): boolean {
  return start <= end ? minute >= start && minute <= end : minute >= start || minute <= end;
}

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
  let lo = Math.min(candidate, other);
  let hi = Math.max(candidate, other);
  for (;;) {
    const mid = lo + Math.floor((hi - lo) / MS_PER_MIN / HALVES) * MS_PER_MIN;
    if (mid === lo) return hi;
    if (mid + offsetMs(mid, timezone) >= wantLocal) hi = mid;
    else lo = mid;
  }
}
