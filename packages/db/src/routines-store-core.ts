import { nextFireAt } from '@magnet/runtime-contracts/schedule';

export const MAX_ROUTINES_PER_USER = 20;
export const MAX_ROUTINE_NAME_LENGTH = 120;
export const MAX_ROUTINE_PROMPT_CHARS = 16_384;
export const MAX_ROUTINE_PROMPT_BYTES = 16_384;
const MAX_CRON_LENGTH = 256;
const MAX_TIMEZONE_LENGTH = 64;

export type PromptAuthor = 'user' | `agent:${string}`;
export type RoutineKind = 'schedule' | 'event';
export type RoutineDelivery = 'chat' | 'room' | 'runs';
const DELIVERIES: readonly string[] = ['chat', 'room', 'runs'] satisfies RoutineDelivery[];

export type RoutineStoreErrorCode =
  'invalid' | 'not_found' | 'limit' | 'conflict' | 'paused_by_user';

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
  delivery_room_id: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  next_fire_at: string | null;
}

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
  paused_by: PromptAuthor | null;
  created_at: Date;
  updated_at: Date;
  version: string;
}

export interface RoutineFields {
  name: string;
  kind: RoutineKind;
  cron: string | null;
  timezone: string;
  eventFilter: Record<string, unknown> | null;
  prompt: string;
  enabled: boolean;
  delivery?: RoutineDelivery;
  deliveryRoomId?: string | null;
}

export interface RoutineStoreErrorDetail {
  field?: string;
  routine?: RoutineJson;
}

export class RoutineStoreError extends Error {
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

export function validateName(name: string): void {
  if (name.length < 1 || name.length > MAX_ROUTINE_NAME_LENGTH) {
    throw invalid('name', `name must be 1-${String(MAX_ROUTINE_NAME_LENGTH)} characters`);
  }
}

export function validatePrompt(prompt: string): void {
  if (prompt.length < 1 || prompt.length > MAX_ROUTINE_PROMPT_CHARS) {
    throw invalid('prompt', `prompt must be 1-${String(MAX_ROUTINE_PROMPT_CHARS)} characters`);
  }
  if (Buffer.byteLength(prompt) > MAX_ROUTINE_PROMPT_BYTES) {
    throw invalid('prompt', `prompt must be at most ${String(MAX_ROUTINE_PROMPT_BYTES)} bytes`);
  }
}

export function validateSchedule(cron: string | null, timezone: string): void {
  if (timezone.length < 1 || timezone.length > MAX_TIMEZONE_LENGTH || !isValidTimezone(timezone)) {
    throw invalid('timezone', 'invalid timezone');
  }
  if (cron === null) return;
  if (cron.length > MAX_CRON_LENGTH || !canFire(cron, timezone)) {
    throw invalid('cron', 'invalid cron expression');
  }
}

export function validateShape(f: Pick<RoutineFields, 'kind' | 'cron' | 'eventFilter'>): void {
  if (f.kind === 'schedule' && f.cron === null) {
    throw invalid('cron', 'cron is required for a schedule routine');
  }
  if (f.kind === 'event' && f.eventFilter === null) {
    throw invalid('event_filter', 'event_filter is required for an event routine');
  }
}

export function validateDelivery(delivery: string, roomId: string | null): void {
  if (!DELIVERIES.includes(delivery)) throw invalid('delivery', 'invalid delivery');
  if (delivery === 'room' && roomId === null) {
    throw invalid('delivery_room_id', 'delivery_room_id is required for room delivery');
  }
}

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
