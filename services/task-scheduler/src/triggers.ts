import { INTERNAL_EVENT_TYPES, neutralisePlatformMark } from '@magnet/runtime-contracts';
import { parseSchedule } from '@magnet/runtime-contracts/schedule';
import { z } from 'zod';

export const DEFAULT_SCHEDULE_GOAL = 'Run your scheduled routine.';
export const DEFAULT_EVENT_GOAL = 'Handle the event that just arrived.';
export const MAX_USER_TEXT_CHARS = 8000;
export const UNTRUSTED_CLOSE_TAG = '</untrusted_event>';
export const MAX_ATTR_CHARS = 200;
export const MAX_GOAL_CHARS_WITH_EVENT = 2000;
export const SCHEDULER_SOURCE = 'task-scheduler';
const SHARED_FILE_EVENT_PREFIX = 'shared_file.';

export interface EventSpec {
  type: string;
  source?: string;
  match?: Record<string, string | number | boolean>;
}

export type DesiredTrigger =
  | { kind: 'schedule'; spec: { schedule: string }; goal: string }
  | { kind: 'event'; spec: EventSpec; goal: string };

export interface ParsedTriggers {
  rows: DesiredTrigger[];
  warnings: string[];
}

export interface EventLike {
  type: string;
  source: string;
  payload: unknown;
  trust?: 'user' | 'system' | 'untrusted';
}

const cronObject = z.object({ schedule: z.string(), goal: z.string().optional() });
const eventFilter = z.object({
  type: z.string().min(1),
  source: z.string().optional(),
  match: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  goal: z.string().optional(),
});

function cronRow(entry: unknown, index: number): DesiredTrigger | string {
  const parsed = cronObject.safeParse(typeof entry === 'string' ? { schedule: entry } : entry);
  if (!parsed.success) return `cron entry ${String(index)} has an unsupported shape`;
  const value = parsed.data;
  try {
    parseSchedule(value.schedule);
  } catch (error) {
    return `cron entry ${String(index)} invalid: ${(error as Error).message}`;
  }
  const goal = value.goal ?? DEFAULT_SCHEDULE_GOAL;
  return { kind: 'schedule', spec: { schedule: value.schedule.trim() }, goal };
}

function eventRow(entry: unknown, index: number): DesiredTrigger | string {
  const parsed = eventFilter.safeParse(entry);
  if (!parsed.success) return `event filter ${String(index)} has an unsupported shape`;
  const { type, source, match, goal } = parsed.data;
  const spec: EventSpec = {
    type,
    ...(source === undefined || source === '' ? {} : { source }),
    ...(match === undefined ? {} : { match }),
  };
  return { kind: 'event', spec, goal: goal ?? DEFAULT_EVENT_GOAL };
}

export interface RoutineLike {
  id: string;
  kind: string;
  cron: string | null;
  timezone: string;
  event_filter: unknown;
  prompt: string;
}

export function routineTrigger(routine: RoutineLike): DesiredTrigger | string {
  if (routine.kind === 'schedule') {
    if (routine.cron === null) return `routine ${routine.id} has no cron`;
    const schedule = `CRON_TZ=${routine.timezone} ${routine.cron.trim()}`;
    try {
      parseSchedule(schedule);
    } catch (error) {
      return `routine ${routine.id} invalid schedule: ${(error as Error).message}`;
    }
    return { kind: 'schedule', spec: { schedule }, goal: routine.prompt };
  }
  if (routine.kind !== 'event') return `routine ${routine.id} has unsupported kind`;
  const built = eventRow(routine.event_filter, 0);
  if (typeof built === 'string' || built.kind !== 'event') {
    return `routine ${routine.id} has an unsupported event filter`;
  }
  return { kind: 'event', spec: built.spec, goal: routine.prompt };
}

function collect(
  entries: unknown,
  build: (entry: unknown, index: number) => DesiredTrigger | string,
  out: ParsedTriggers,
): void {
  if (entries === undefined) return;
  if (!Array.isArray(entries)) {
    out.warnings.push('trigger list is not an array');
    return;
  }
  entries.forEach((entry: unknown, index) => {
    const built = build(entry, index);
    if (typeof built === 'string') out.warnings.push(built);
    else out.rows.push(built);
  });
}

export function parseTriggers(
  triggersJson: Uint8Array | string,
  definitionVersion: number,
): ParsedTriggers {
  const out: ParsedTriggers = { rows: [], warnings: [] };
  const text =
    typeof triggersJson === 'string' ? triggersJson : Buffer.from(triggersJson).toString();
  let doc: unknown;
  try {
    doc = text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    out.warnings.push(`definition v${String(definitionVersion)}: triggers are not valid JSON`);
    return out;
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    out.warnings.push(`definition v${String(definitionVersion)}: unsupported triggers shape`);
    return out;
  }
  const obj = doc as Record<string, unknown>;
  collect(obj['crons'], cronRow, out);
  collect(obj['event_filters'], eventRow, out);
  return out;
}

export function matchesEvent(filter: EventSpec, event: EventLike): boolean {
  if (filter.type !== event.type) return false;
  if (filter.source !== undefined && filter.source !== '' && filter.source !== event.source)
    return false;
  const entries = Object.entries(filter.match ?? {});
  if (entries.length === 0) return true;
  const payload = event.payload;
  if (typeof payload !== 'object' || payload === null) return false;
  const record = payload as Record<string, unknown>;
  return entries.every(([key, expected]) => key in record && record[key] === expected);
}

export function isInternalEvent(event: {
  type: string;
  source: string;
  trust?: EventLike['trust'];
}): boolean {
  return (
    INTERNAL_EVENT_TYPES.has(event.type) ||
    event.source === SCHEDULER_SOURCE ||
    event.trust === 'system' ||
    event.type.startsWith(SHARED_FILE_EVENT_PREFIX)
  );
}

const JSON_OPEN_BRACKET = '\\u005b';

function escapeMarkup(json: string): string {
  const escaped = json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return neutralisePlatformMark(escaped, JSON_OPEN_BRACKET);
}

function attribute(value: string): string {
  return JSON.stringify(value.replace(/["<>]/g, '').slice(0, MAX_ATTR_CHARS));
}

export function buildUserText(goal: string, event?: EventLike): string {
  if (event === undefined) return goal.slice(0, MAX_USER_TEXT_CHARS);
  const tag = `<untrusted_event type=${attribute(event.type)} source=${attribute(event.source)}>`;
  const head = `${goal.slice(0, MAX_GOAL_CHARS_WITH_EVENT)}\n\n${tag}`;
  const room = MAX_USER_TEXT_CHARS - head.length - UNTRUSTED_CLOSE_TAG.length;
  const body = escapeMarkup(JSON.stringify(event.payload) ?? 'null').slice(0, room);
  return `${head}${body}${UNTRUSTED_CLOSE_TAG}`;
}
