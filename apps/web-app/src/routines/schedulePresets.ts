import { CreateRoutine } from '@magnet/api-contract';

const MINUTE_MAX = 59;
const HOUR_MAX = 23;
const MONTH_DAY_MAX = 28;
const WEEKDAY_MAX = 6;
const UTC = 'UTC';
const PAD_WIDTH = 2;
const CRON_FIELDS = 5;
const NO_CRON = 'Enter a cron expression.';
const BAD_CRON = 'Not a valid cron expression. Use five fields, for example 0 9 * * *.';
const BAD_TIME = 'Choose a time.';
const BAD_MINUTE = 'Minute must be between 0 and 59.';

export type PresetId = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom';

export interface PresetOption {
  id: PresetId;
  label: string;
}

export const PRESETS: readonly PresetOption[] = [
  { id: 'hourly', label: 'Hourly' },
  { id: 'daily', label: 'Daily' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'custom', label: 'Custom' },
];

export const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export interface Schedule {
  preset: PresetId;
  minute: number;
  time: string;
  weekday: number;
  monthDay: number;
  custom: string;
}

export const DEFAULT_SCHEDULE: Schedule = {
  preset: 'daily',
  minute: 0,
  time: '09:00',
  weekday: 1,
  monthDay: 1,
  custom: '0 9 * * *',
};

function pad(value: number): string {
  return String(value).padStart(PAD_WIDTH, '0');
}

function timeParts(time: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const [, hourText, minuteText] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText);
  return hour <= HOUR_MAX && minute <= MINUTE_MAX ? { hour, minute } : null;
}

function isMinute(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MINUTE_MAX;
}

function dailyFields(time: string): string | null {
  const parts = timeParts(time);
  return parts && `${parts.minute} ${parts.hour}`;
}

export function buildCron(schedule: Schedule): string {
  const { preset, minute, time, weekday, monthDay, custom } = schedule;
  if (preset === 'custom') return custom.trim();
  if (preset === 'hourly') return isMinute(minute) ? `${minute} * * * *` : '';
  const at = dailyFields(time);
  if (at === null) return '';
  if (preset === 'daily') return `${at} * * *`;
  if (preset === 'weekdays') return `${at} * * 1-5`;
  if (preset === 'weekly') return `${at} * * ${weekday}`;
  return `${at} ${monthDay} * *`;
}

function field(text: string | undefined, max: number, min = 0): number | null {
  if (text === undefined || !/^\d{1,2}$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

function clock(minute: number, hour: number): string {
  return `${pad(hour)}:${pad(minute)}`;
}

function customSchedule(cron: string): Schedule {
  return { ...DEFAULT_SCHEDULE, preset: 'custom', custom: cron };
}

function timedSchedule(fields: string[], cron: string): Schedule | null {
  const minute = field(fields[0], MINUTE_MAX);
  const hour = field(fields[1], HOUR_MAX);
  const [, , dom, month, dow] = fields;
  if (minute === null || hour === null || month !== '*') return null;
  const base = { ...DEFAULT_SCHEDULE, time: clock(minute, hour), custom: cron };
  if (dom === '*' && dow === '*') return { ...base, preset: 'daily' };
  if (dom === '*' && dow === '1-5') return { ...base, preset: 'weekdays' };
  const weekday = field(dow, WEEKDAY_MAX);
  if (dom === '*' && weekday !== null) return { ...base, preset: 'weekly', weekday };
  const monthDay = field(dom, MONTH_DAY_MAX, 1);
  if (dow === '*' && monthDay !== null) return { ...base, preset: 'monthly', monthDay };
  return null;
}

export function parseCron(cron: string): Schedule {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== CRON_FIELDS) return customSchedule(cron);
  const [min, hour, dom, month, dow] = fields;
  const minute = field(min, MINUTE_MAX);
  const hourly = minute !== null && [hour, dom, month, dow].every((f) => f === '*');
  if (hourly) return { ...DEFAULT_SCHEDULE, preset: 'hourly', minute, custom: cron };
  return timedSchedule(fields, cron) ?? customSchedule(cron);
}

export function cronError(cron: string): string | null {
  if (cron.trim() === '') return NO_CRON;
  const probe = { agent_id: 'probe', name: 'probe', kind: 'schedule', prompt: 'probe', cron };
  const result = CreateRoutine.safeParse(probe);
  if (result.success) return null;
  return result.error.issues.some((issue) => issue.path[0] === 'cron') ? BAD_CRON : null;
}

export function scheduleError(schedule: Schedule): string | null {
  if (schedule.preset === 'custom') return cronError(schedule.custom);
  if (schedule.preset === 'hourly') return isMinute(schedule.minute) ? null : BAD_MINUTE;
  return timeParts(schedule.time) === null ? BAD_TIME : null;
}

export function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || UTC;
  } catch {
    return UTC;
  }
}

export function timezoneOptions(current: string): string[] {
  const intl = Intl as { supportedValuesOf?: (key: string) => string[] };
  const known = intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : [];
  return [...new Set([UTC, current, ...known])].sort((a, b) => a.localeCompare(b));
}
