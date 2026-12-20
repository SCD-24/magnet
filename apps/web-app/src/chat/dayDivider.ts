export interface DayLabel {
  key: string;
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
