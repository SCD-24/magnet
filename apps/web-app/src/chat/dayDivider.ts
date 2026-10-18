/** A calendar day (in the viewer's zone) ready for a <time> element. */
export interface DayLabel {
  /** Local calendar day as YYYY-MM-DD; two entries share a day when their keys match. */
  key: string;
  /** Label shown in the divider: Today, Yesterday or a short date. */
  label: string;
}

const MS_PER_DAY = 86_400_000;
const PAD_WIDTH = 2;

function pad(value: number): string {
  return String(value).padStart(PAD_WIDTH, '0');
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function labelFor(date: Date, now: Date, locale: string | undefined): string {
  const days = Math.round((startOfDay(now).getTime() - startOfDay(date).getTime()) / MS_PER_DAY);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/**
 * The local calendar day of an ISO timestamp.
 * @param at - ISO time, if the entry carries one.
 * @param now - the current time, which decides Today and Yesterday.
 * @param locale - locale of the date label; defaults to the browser's.
 * @returns the day, or undefined when the time is missing or invalid.
 */
export function dayOf(
  at: string | undefined,
  now: Date = new Date(),
  locale?: string,
): DayLabel | undefined {
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  const key = `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return { key, label: labelFor(date, now, locale) };
}

/**
 * Finds where each local calendar day starts. Entries without a usable timestamp never start a
 * day and never end one.
 * @param stamps - the ISO time of each entry, in order.
 * @param now - the current time.
 * @param locale - locale of the date labels.
 * @returns per entry, the day it starts, or undefined.
 */
export function dayBreaks(
  stamps: (string | undefined)[],
  now: Date = new Date(),
  locale?: string,
): (DayLabel | undefined)[] {
  let current: string | undefined;
  return stamps.map((at) => {
    const day = dayOf(at, now, locale);
    if (!day || day.key === current) return undefined;
    current = day.key;
    return day;
  });
}
