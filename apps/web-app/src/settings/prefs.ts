import type { NotificationPrefs } from '../api';

const MINUTES_PER_HOUR = 60;
const SECS_PER_MINUTE = 60;
const PAD = 2;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const FALLBACK_ZONE = 'UTC';

const BATCH_MINUTES = { a: 5, b: 15, c: 30, d: 60 };

export const BATCH_CHOICES = Object.values(BATCH_MINUTES).map((m) => m * SECS_PER_MINUTE);

export interface PrefsForm {
  start: string;
  end: string;
  timezone: string;
  batchSecs: number;
}

export interface PrefsErrors {
  quiet?: string;
  timezone?: string;
  form?: string;
}

export function minutesToTime(min: number | null): string {
  if (min === null) return '';
  const hours = String(Math.floor(min / MINUTES_PER_HOUR)).padStart(PAD, '0');
  return `${hours}:${String(min % MINUTES_PER_HOUR).padStart(PAD, '0')}`;
}

export function timeToMinutes(value: string): number | null {
  const hit = TIME.exec(value);
  if (!hit) return null;
  const [, hours, minutes] = hit;
  return Number(hours) * MINUTES_PER_HOUR + Number(minutes);
}

export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || FALLBACK_ZONE;
}

export function timeZones(current: string): string[] {
  const intl = Intl as { supportedValuesOf?: (key: string) => string[] };
  const known =
    typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
  return [...new Set([...known, current, browserZone(), FALLBACK_ZONE])].sort();
}

export function batchChoices(current: number): number[] {
  return [...new Set([...BATCH_CHOICES, current])].sort((a, b) => a - b);
}

export function batchLabel(secs: number): string {
  if (secs % SECS_PER_MINUTE !== 0) return `${secs} seconds`;
  const minutes = secs / SECS_PER_MINUTE;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export function fromPrefs(prefs: NotificationPrefs): PrefsForm {
  const { quietStartMin, quietEndMin, timezone, batchWindowSecs } = prefs;
  const noQuietHours = quietStartMin === null && quietEndMin === null;
  return {
    start: minutesToTime(quietStartMin),
    end: minutesToTime(quietEndMin),
    timezone: noQuietHours ? browserZone() : timezone,
    batchSecs: batchWindowSecs,
  };
}

export function toPrefs(form: PrefsForm): NotificationPrefs {
  return {
    quietStartMin: timeToMinutes(form.start),
    quietEndMin: timeToMinutes(form.end),
    timezone: form.timezone,
    batchWindowSecs: form.batchSecs,
  };
}

export function validatePrefs(form: PrefsForm): PrefsErrors {
  const errors: PrefsErrors = {};
  const { start, end } = form;
  if ((start === '') !== (end === '')) {
    errors.quiet = 'Set both a start and an end time, or clear both.';
  } else if (start !== '' && (timeToMinutes(start) === null || timeToMinutes(end) === null)) {
    errors.quiet = 'Enter times like 22:00.';
  }
  if (form.timezone === '') errors.timezone = 'Choose a time zone.';
  return errors;
}
