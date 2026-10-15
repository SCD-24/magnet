import type { NotificationPrefs } from '../api';

const MINUTES_PER_HOUR = 60;
const SECS_PER_MINUTE = 60;
const PAD = 2;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const FALLBACK_ZONE = 'UTC';

const BATCH_MINUTES = { a: 5, b: 15, c: 30, d: 60 };

/** Batch window choices, in seconds (5, 15, 30 and 60 minutes). */
export const BATCH_CHOICES = Object.values(BATCH_MINUTES).map((m) => m * SECS_PER_MINUTE);

/** Editable form of NotificationPrefs. */
export interface PrefsForm {
  /** Quiet hours start as HH:MM, empty when none. */
  start: string;
  end: string;
  timezone: string;
  batchSecs: number;
}

/** Inline validation messages by field. */
export interface PrefsErrors {
  quiet?: string;
  timezone?: string;
  /** Server-side rejection that cannot be tied to one field. */
  form?: string;
}

/**
 * Formats minutes since midnight for a time input.
 * @param min - minutes, or null for none.
 * @returns HH:MM, or an empty string.
 */
export function minutesToTime(min: number | null): string {
  if (min === null) return '';
  const hours = String(Math.floor(min / MINUTES_PER_HOUR)).padStart(PAD, '0');
  return `${hours}:${String(min % MINUTES_PER_HOUR).padStart(PAD, '0')}`;
}

/**
 * Parses a time input value.
 * @param value - HH:MM text.
 * @returns minutes since midnight, or null when empty or malformed.
 */
export function timeToMinutes(value: string): number | null {
  const hit = TIME.exec(value);
  if (!hit) return null;
  const [, hours, minutes] = hit;
  return Number(hours) * MINUTES_PER_HOUR + Number(minutes);
}

/**
 * The browser's time zone.
 * @returns an IANA zone name.
 */
export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || FALLBACK_ZONE;
}

/**
 * Zones to offer; falls back to the current zone and UTC when the runtime cannot list them.
 * @param current - zone that must be selectable.
 * @returns sorted zone names.
 */
export function timeZones(current: string): string[] {
  const intl = Intl as { supportedValuesOf?: (key: string) => string[] };
  const known =
    typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
  return [...new Set([...known, current, browserZone(), FALLBACK_ZONE])].sort();
}

/**
 * Batch window choices including the saved value.
 * @param current - saved window in seconds.
 * @returns ascending seconds.
 */
export function batchChoices(current: number): number[] {
  return [...new Set([...BATCH_CHOICES, current])].sort((a, b) => a - b);
}

/**
 * Label of a batch window.
 * @param secs - window in seconds.
 * @returns e.g. '15 minutes'.
 */
export function batchLabel(secs: number): string {
  if (secs % SECS_PER_MINUTE !== 0) return `${secs} seconds`;
  const minutes = secs / SECS_PER_MINUTE;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/**
 * Builds the form from saved prefs; without quiet hours the zone defaults to the browser's.
 * @param prefs - prefs from the server.
 * @returns the form.
 */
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

/**
 * Converts the form to the request body.
 * @param form - validated form.
 * @returns prefs for the server.
 */
export function toPrefs(form: PrefsForm): NotificationPrefs {
  return {
    quietStartMin: timeToMinutes(form.start),
    quietEndMin: timeToMinutes(form.end),
    timezone: form.timezone,
    batchWindowSecs: form.batchSecs,
  };
}

/**
 * Checks the form before saving.
 * @param form - the form.
 * @returns messages by field; empty when valid.
 */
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
