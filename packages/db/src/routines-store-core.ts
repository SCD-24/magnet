import { nextFireAt } from '@magnet/runtime-contracts/schedule';

/** Maximum routines one user may own, across all their agents. */
export const MAX_ROUTINES_PER_USER = 20;
/** Maximum routine name length in characters (mirrors scheduling.routine CHECK). */
export const MAX_ROUTINE_NAME_LENGTH = 120;
/** Maximum prompt size in characters. */
export const MAX_ROUTINE_PROMPT_CHARS = 16_384;
/** The table caps a prompt at 16 KiB of UTF-8 (characters alone under-count). */
export const MAX_ROUTINE_PROMPT_BYTES = 16_384;
const MAX_CRON_LENGTH = 256;
const MAX_TIMEZONE_LENGTH = 64;

/** Who wrote a routine's prompt: the user, or `agent:<ulid>`. */
export type PromptAuthor = 'user' | `agent:${string}`;
/** How a routine starts. */
export type RoutineKind = 'schedule' | 'event';
/** Where a routine's result is posted: the user's chat, a room, or run history only. */
export type RoutineDelivery = 'chat' | 'room' | 'runs';
const DELIVERIES: readonly string[] = ['chat', 'room', 'runs'] satisfies RoutineDelivery[];

/** Why a store call failed; callers map it to an HTTP status or a tool error. */
export type RoutineStoreErrorCode =
  'invalid' | 'not_found' | 'limit' | 'conflict' | 'paused_by_user';

/** A routine as the store returns it (public snake_case shape plus version and next fire). */
export interface RoutineJson {
  id: string;
  agent_id: string;
  name: string;
  kind: RoutineKind;
  cron: string | null;
  timezone: string;
  event_filter: Record<string, unknown> | null;
  prompt: string;
  enabled: boolean;
  delivery: RoutineDelivery;
  /** The room results are posted in; set only when `delivery` is `room`. */
  delivery_room_id: string | null;
  created_at: string;
  updated_at: string;
  /** Opaque optimistic-concurrency token; changes on every update. */
  version: number;
  /** Next scheduled fire (ISO-8601 UTC); null for event and disabled routines. */
  next_fire_at: string | null;
}

/** A stored routine row. */
export interface RoutineRow {
  id: string;
  agent_id: string;
  name: string;
  kind: RoutineKind;
  cron: string | null;
  timezone: string;
  event_filter: Record<string, unknown> | null;
  prompt: string;
  enabled: boolean;
  delivery: RoutineDelivery;
  delivery_room_id: string | null;
  /** Who switched the routine off: `user` or `agent:<ulid>`; null when enabled or not known. */
  paused_by: PromptAuthor | null;
  created_at: Date;
  updated_at: Date;
  version: string;
}

/** The editable fields of a routine. */
export interface RoutineFields {
  name: string;
  kind: RoutineKind;
  cron: string | null;
  timezone: string;
  eventFilter: Record<string, unknown> | null;
  prompt: string;
  enabled: boolean;
  /** Default `chat`. */
  delivery?: RoutineDelivery;
  /** Required for `room` delivery; stored only then (any other delivery stores null). */
  deliveryRoomId?: string | null;
}

/** Extra detail a store error can carry. */
export interface RoutineStoreErrorDetail {
  /** Offending input field for `invalid`. */
  field?: string;
  /** Current routine for a version `conflict`. */
  routine?: RoutineJson;
}

/** Typed failure of a routines-store call. */
export class RoutineStoreError extends Error {
  /** @param code - failure class. @param message - human text. @param detail - extra context. */
  constructor(
    readonly code: RoutineStoreErrorCode,
    message: string,
    readonly detail: RoutineStoreErrorDetail = {},
  ) {
    super(message);
    this.name = 'RoutineStoreError';
  }
}

const invalid = (field: string, message: string): RoutineStoreError =>
  new RoutineStoreError('invalid', message, { field });

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function canFire(cron: string, tz: string): boolean {
  if (cron.trim() === '') return false;
  try {
    nextFireAt(`CRON_TZ=${tz} ${cron.trim()}`, new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a routine name.
 * @param name - candidate name.
 * @throws RoutineStoreError `invalid` when empty or over the limit.
 */
export function validateName(name: string): void {
  if (name.length < 1 || name.length > MAX_ROUTINE_NAME_LENGTH) {
    throw invalid('name', `name must be 1-${String(MAX_ROUTINE_NAME_LENGTH)} characters`);
  }
}

/**
 * Validate a routine prompt (characters and UTF-8 bytes).
 * @param prompt - candidate prompt.
 * @throws RoutineStoreError `invalid` when empty or over a limit.
 */
export function validatePrompt(prompt: string): void {
  if (prompt.length < 1 || prompt.length > MAX_ROUTINE_PROMPT_CHARS) {
    throw invalid('prompt', `prompt must be 1-${String(MAX_ROUTINE_PROMPT_CHARS)} characters`);
  }
  if (Buffer.byteLength(prompt) > MAX_ROUTINE_PROMPT_BYTES) {
    throw invalid('prompt', `prompt must be at most ${String(MAX_ROUTINE_PROMPT_BYTES)} bytes`);
  }
}

/**
 * Validate a timezone and cron pair with the scheduler's own parser.
 * @param cron - cron expression, or null (event routine).
 * @param timezone - IANA timezone name.
 * @throws RoutineStoreError `invalid` when either is unusable.
 */
export function validateSchedule(cron: string | null, timezone: string): void {
  if (timezone.length < 1 || timezone.length > MAX_TIMEZONE_LENGTH || !isValidTimezone(timezone)) {
    throw invalid('timezone', 'invalid timezone');
  }
  if (cron === null) return;
  if (cron.length > MAX_CRON_LENGTH || !canFire(cron, timezone)) {
    throw invalid('cron', 'invalid cron expression');
  }
}

/**
 * Validate that a routine carries what its kind needs.
 * @param f - kind, cron and event filter.
 * @throws RoutineStoreError `invalid` when the kind's trigger is missing.
 */
export function validateShape(f: Pick<RoutineFields, 'kind' | 'cron' | 'eventFilter'>): void {
  if (f.kind === 'schedule' && f.cron === null) {
    throw invalid('cron', 'cron is required for a schedule routine');
  }
  if (f.kind === 'event' && f.eventFilter === null) {
    throw invalid('event_filter', 'event_filter is required for an event routine');
  }
}

/**
 * Validate a delivery and the room id it carries (room membership is checked by the store).
 * @param delivery - candidate delivery.
 * @param roomId - room id, or null.
 * @throws RoutineStoreError `invalid` on an unknown delivery or a room delivery without a room.
 */
export function validateDelivery(delivery: string, roomId: string | null): void {
  if (!DELIVERIES.includes(delivery)) throw invalid('delivery', 'invalid delivery');
  if (delivery === 'room' && roomId === null) {
    throw invalid('delivery_room_id', 'delivery_room_id is required for room delivery');
  }
}

/**
 * Validate every field of a new routine.
 * @param f - candidate fields.
 * @throws RoutineStoreError `invalid` on the first failing field.
 */
export function validateFields(f: RoutineFields): void {
  validateName(f.name);
  validatePrompt(f.prompt);
  validateShape(f);
  validateSchedule(f.cron, f.timezone);
  validateDelivery(f.delivery ?? 'chat', f.deliveryRoomId ?? null);
}

function fireTime(row: RoutineRow, now: Date): string | null {
  if (row.kind !== 'schedule' || !row.enabled || row.cron === null) return null;
  try {
    return nextFireAt(`CRON_TZ=${row.timezone} ${row.cron}`, now).toISOString();
  } catch {
    return null;
  }
}

/**
 * Serialize a stored routine to the public snake_case JSON shape.
 * @param row - routine row.
 * @param now - instant the next fire time is computed after.
 */
export function toJson(row: RoutineRow, now: Date): RoutineJson {
  return {
    id: row.id,
    agent_id: row.agent_id,
    name: row.name,
    kind: row.kind,
    cron: row.cron,
    timezone: row.timezone,
    event_filter: row.event_filter,
    prompt: row.prompt,
    enabled: row.enabled,
    delivery: row.delivery,
    delivery_room_id: row.delivery_room_id,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    version: Number(row.version),
    next_fire_at: fireTime(row, now),
  };
}
