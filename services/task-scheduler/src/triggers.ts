import { INTERNAL_EVENT_TYPES } from '@magnet/runtime-contracts';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

/** Timezone used when a schedule has no `CRON_TZ=` prefix. */
export const DEFAULT_CRON_TZ = 'UTC';
/** Goal used for a schedule trigger that declares none. */
export const DEFAULT_SCHEDULE_GOAL = 'Run your scheduled routine.';
/** Goal used for an event trigger that declares none. */
export const DEFAULT_EVENT_GOAL = 'Handle the event that just arrived.';
/** Max length of the user text handed to a task. */
export const MAX_USER_TEXT_CHARS = 8000;
/** Closing tag of the untrusted event envelope. */
export const UNTRUSTED_CLOSE_TAG = '</untrusted_event>';
/** Max length of the type/source attribute values in the envelope. */
export const MAX_ATTR_CHARS = 200;
/** Max length of the goal when an event is appended (leaves room for the payload). */
export const MAX_GOAL_CHARS_WITH_EVENT = 2000;
/** Source stamped on events the scheduler emits. */
export const SCHEDULER_SOURCE = 'task-scheduler';

const TZ_PREFIX = /^CRON_TZ=(?<tz>\S+)\s+(?<expr>\S.*)$/;

/** Filter an event trigger matches against. */
export interface EventSpec {
  type: string;
  source?: string;
  match?: Record<string, string | number | boolean>;
}

/** A trigger row the registry definition asks for. */
export type DesiredTrigger =
  | { kind: 'schedule'; spec: { schedule: string }; goal: string }
  | { kind: 'event'; spec: EventSpec; goal: string };

/** Result of parsing a definition's triggers. */
export interface ParsedTriggers {
  rows: DesiredTrigger[];
  warnings: string[];
}

/** The event fields trigger matching reads. */
export interface EventLike {
  type: string;
  source: string;
  payload: unknown;
}

const cronObject = z.object({ schedule: z.string(), goal: z.string().optional() });
const eventFilter = z.object({
  type: z.string().min(1),
  source: z.string().optional(),
  match: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  goal: z.string().optional(),
});

function parseSchedule(schedule: string): { expression: string; tz: string } {
  const m = TZ_PREFIX.exec(schedule.trim());
  const tz = m?.groups?.tz ?? DEFAULT_CRON_TZ;
  const expression = (m?.groups?.expr ?? schedule).trim();
  if (expression === '') throw new Error('empty cron expression');
  new Intl.DateTimeFormat('en-US', { timeZone: tz });
  CronExpressionParser.parse(expression, { tz });
  return { expression, tz };
}

/**
 * Next fire time of a schedule (optional `CRON_TZ=<zone> ` prefix, UTC default).
 * @param schedule - cron schedule text.
 * @param from - instant to search after.
 * @returns the next fire instant.
 * @throws Error when the schedule is invalid.
 */
export function nextFireAt(schedule: string, from: Date): Date {
  const { expression, tz } = parseSchedule(schedule);
  return CronExpressionParser.parse(expression, { tz, currentDate: from }).next().toDate();
}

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

/**
 * Parse a definition's triggers JSON into desired trigger rows.
 * Unparseable entries are skipped with a warning (never containing goals).
 * @param triggersJson - UTF-8 JSON bytes (or text) of the triggers object.
 * @param definitionVersion - definition version, used in warnings.
 * @returns desired rows and warnings.
 */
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

/**
 * Whether an event satisfies an event filter.
 * @param filter - the trigger spec.
 * @param event - the candidate event.
 * @returns true when type, optional source and every match key strictly equal.
 */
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

/**
 * Whether an event was emitted by the platform itself (never fires triggers).
 * @param event - type and source of the event.
 */
export function isInternalEvent(event: { type: string; source: string }): boolean {
  return INTERNAL_EVENT_TYPES.has(event.type) || event.source === SCHEDULER_SOURCE;
}

/** Escape markup characters in serialized JSON (still valid JSON). */
function escapeMarkup(json: string): string {
  return json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

/** Quote an attribute value after stripping quotes and angle brackets. */
function attribute(value: string): string {
  return JSON.stringify(value.replace(/["<>]/g, '').slice(0, MAX_ATTR_CHARS));
}

/**
 * Build the task's user text: the goal plus the matched event as untrusted data.
 * The payload is escaped so it cannot close the envelope, and only the payload is
 * truncated so the closing tag is always present.
 * @param goal - trigger goal.
 * @param event - matched event, for event triggers.
 * @returns text of at most MAX_USER_TEXT_CHARS.
 */
export function buildUserText(goal: string, event?: EventLike): string {
  if (event === undefined) return goal.slice(0, MAX_USER_TEXT_CHARS);
  const tag = `<untrusted_event type=${attribute(event.type)} source=${attribute(event.source)}>`;
  const head = `${goal.slice(0, MAX_GOAL_CHARS_WITH_EVENT)}\n\n${tag}`;
  const room = MAX_USER_TEXT_CHARS - head.length - UNTRUSTED_CLOSE_TAG.length;
  const body = escapeMarkup(JSON.stringify(event.payload) ?? 'null').slice(0, room);
  return `${head}${body}${UNTRUSTED_CLOSE_TAG}`;
}
