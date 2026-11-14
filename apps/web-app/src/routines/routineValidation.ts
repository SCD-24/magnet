import { Routine, type RoutineDelivery } from '@magnet/api-contract';
import type { ZodType } from 'zod';
import { scheduleError, type Schedule } from './schedulePresets';

/** Most bytes the API accepts in a prompt. */
const PROMPT_MAX_BYTES = 16384;
const NAME_MAX = 120;

/** What the dialog edits. */
export interface RoutineValues {
  name: string;
  prompt: string;
  schedule: Schedule;
  timezone: string;
  enabled: boolean;
  delivery: RoutineDelivery;
  /** The room results go to; '' while none is picked. */
  deliveryRoomId: string;
}

/** Inline error of each field; a field without an entry is fine. */
export interface FieldErrors {
  name?: string;
  prompt?: string;
  schedule?: string;
  timezone?: string;
  deliveryRoom?: string;
}

const NAME_REQUIRED = 'Give the routine a name.';
const NAME_TOO_LONG = `Name must be ${String(NAME_MAX)} characters or fewer.`;
const PROMPT_REQUIRED = 'Describe what the agent should do.';
const PROMPT_TOO_LONG = 'Prompt is too long. Shorten it and try again.';
const TIMEZONE_INVALID = 'Choose a valid timezone.';
const ROOM_REQUIRED = 'Choose a room.';

function valid(schema: ZodType, value: string): boolean {
  return schema.safeParse(value).success;
}

function nameError(name: string): string | undefined {
  if (name.trim() === '') return NAME_REQUIRED;
  return valid(Routine.shape.name, name.trim()) ? undefined : NAME_TOO_LONG;
}

const ONE_BYTE_MAX = 0x7f;
const TWO_BYTE_MAX = 0x7ff;
const THREE_BYTE_MAX = 0xffff;
const TWO = 2;
const THREE = 3;
const FOUR = 4;

/** Size of `text` in UTF-8, the unit the API caps the prompt in. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= ONE_BYTE_MAX) bytes += 1;
    else if (code <= TWO_BYTE_MAX) bytes += TWO;
    else bytes += code <= THREE_BYTE_MAX ? THREE : FOUR;
  }
  return bytes;
}

function promptError(prompt: string): string | undefined {
  if (prompt.trim() === '') return PROMPT_REQUIRED;
  const trimmed = prompt.trim();
  const fits = utf8Length(trimmed) <= PROMPT_MAX_BYTES;
  return fits && valid(Routine.shape.prompt, trimmed) ? undefined : PROMPT_TOO_LONG;
}

/**
 * Checks the dialog's values against the API contract.
 * @param values - the values being saved.
 * @param scheduled - false for an event routine, whose schedule and timezone are not edited.
 * @returns the error of every invalid field; empty when the values can be saved.
 */
export function validateValues(values: RoutineValues, scheduled: boolean): FieldErrors {
  const errors: FieldErrors = {};
  const name = nameError(values.name);
  const prompt = promptError(values.prompt);
  if (name) errors.name = name;
  if (prompt) errors.prompt = prompt;
  if (values.delivery === 'room' && values.deliveryRoomId === '')
    errors.deliveryRoom = ROOM_REQUIRED;
  if (!scheduled) return errors;
  const schedule = scheduleError(values.schedule);
  if (schedule) errors.schedule = schedule;
  if (!valid(Routine.shape.timezone, values.timezone)) errors.timezone = TIMEZONE_INVALID;
  return errors;
}

const SERVER_FIELDS: Record<string, keyof FieldErrors> = {
  name: 'name',
  prompt: 'prompt',
  cron: 'schedule',
  timezone: 'timezone',
  delivery_room_id: 'deliveryRoom',
};

/**
 * Field errors from a 400/422 body of the form `{ fields: { name: [message] } }`.
 * @param body - the parsed error body.
 * @returns the errors the dialog can show inline; empty when the body names no known field.
 */
export function serverFieldErrors(body: unknown): FieldErrors {
  const fields = (body as { fields?: unknown } | null)?.fields;
  const errors: FieldErrors = {};
  if (typeof fields !== 'object' || fields === null) return errors;
  for (const [key, messages] of Object.entries(fields)) {
    const target = SERVER_FIELDS[key];
    const first = Array.isArray(messages) ? (messages[0] as unknown) : undefined;
    if (target && typeof first === 'string') errors[target] = first;
  }
  return errors;
}
