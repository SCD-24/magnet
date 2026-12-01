import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

/** Maximum routine name length (mirrors scheduling.routine CHECK). */
const ROUTINE_NAME_MAX = 120;
/** Maximum cron expression length. */
const ROUTINE_CRON_MAX = 256;
/** Maximum IANA timezone name length. */
const ROUTINE_TIMEZONE_MAX = 64;
/** Maximum prompt size in characters (the table caps it at 16 KiB). */
const ROUTINE_PROMPT_MAX = 16384;

/** True when `tz` is an IANA timezone name the runtime recognises. */
function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** True when `expr` parses with cron-parser, the parser the task-scheduler uses. */
function isValidCron(expr: string): boolean {
  // cron-parser treats an empty expression as a default schedule; reject it instead.
  if (expr.trim() === '') return false;
  try {
    CronExpressionParser.parse(expr.trim());
    return true;
  } catch {
    return false;
  }
}

const id = z.string().min(1);
const name = z.string().min(1).max(ROUTINE_NAME_MAX);
const prompt = z.string().min(1).max(ROUTINE_PROMPT_MAX);
const cron = z
  .string()
  .min(1)
  .max(ROUTINE_CRON_MAX)
  .refine(isValidCron, { error: 'invalid cron expression' });
const timezone = z
  .string()
  .min(1)
  .max(ROUTINE_TIMEZONE_MAX)
  .refine(isValidTimezone, { error: 'invalid timezone' });
const eventFilter = z.record(z.string(), z.unknown());

/** How a routine starts: on a cron `schedule`, or when a matching `event` arrives. */
export const RoutineKind = z.enum(['schedule', 'event']);
/** Inferred type of {@link RoutineKind}. */
export type RoutineKind = z.infer<typeof RoutineKind>;

/**
 * Where a routine's result is posted: the agent's `chat` with the user (default), a `room`
 * (named by `delivery_room_id`), or `runs` (run history only).
 */
export const RoutineDelivery = z.enum(['chat', 'room', 'runs']);
/** Inferred type of {@link RoutineDelivery}. */
export type RoutineDelivery = z.infer<typeof RoutineDelivery>;

const ROOM_ID_REQUIRED = 'delivery_room_id is required for room delivery';

/** A stored routine as the Platform API returns it. */
export const Routine = z.object({
  id,
  agent_id: id,
  name,
  kind: RoutineKind,
  cron: cron.nullable(),
  timezone,
  event_filter: eventFilter.nullable(),
  prompt,
  enabled: z.boolean(),
  delivery: RoutineDelivery,
  delivery_room_id: id.nullable(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  /**
   * Lowercase hex SHA-256 of the routine's agent, kind, event filter and prompt (the `spec_hash`
   * a grant is bound to). The Platform API's routine routes send it; it is the value to put in
   * `PUT /v1/routines/:rid/grant`.
   */
  spec_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
/** Inferred type of {@link Routine}. */
export type Routine = z.infer<typeof Routine>;

/**
 * Request body to create a routine. A `schedule` routine needs `cron`; an `event` routine
 * needs `event_filter`; `room` delivery needs `delivery_room_id`. Strict.
 */
export const CreateRoutine = z
  .object({
    agent_id: id,
    name,
    kind: RoutineKind,
    cron: cron.nullish(),
    timezone: timezone.default('UTC'),
    event_filter: eventFilter.nullish(),
    prompt,
    enabled: z.boolean().default(true),
    delivery: RoutineDelivery.default('chat'),
    delivery_room_id: id.nullish(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.delivery === 'room' && value.delivery_room_id == null) {
      ctx.addIssue({ code: 'custom', path: ['delivery_room_id'], message: ROOM_ID_REQUIRED });
    }
    if (value.kind === 'schedule' && value.cron == null) {
      ctx.addIssue({
        code: 'custom',
        path: ['cron'],
        message: 'cron is required for a schedule routine',
      });
    }
    if (value.kind === 'event' && value.event_filter == null) {
      ctx.addIssue({
        code: 'custom',
        path: ['event_filter'],
        message: 'event_filter is required for an event routine',
      });
    }
  });
/** Inferred (parsed) type of {@link CreateRoutine}. */
export type CreateRoutine = z.infer<typeof CreateRoutine>;

/**
 * Request body to update a routine: any subset of the editable fields. Setting `delivery` to
 * `room` needs `delivery_room_id` in the same update. Strict.
 */
export const UpdateRoutine = z
  .object({
    name: name.optional(),
    cron: cron.nullable().optional(),
    timezone: timezone.optional(),
    event_filter: eventFilter.nullable().optional(),
    prompt: prompt.optional(),
    enabled: z.boolean().optional(),
    delivery: RoutineDelivery.optional(),
    delivery_room_id: id.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.delivery === 'room' && value.delivery_room_id == null) {
      ctx.addIssue({ code: 'custom', path: ['delivery_room_id'], message: ROOM_ID_REQUIRED });
    }
  });
/** Inferred type of {@link UpdateRoutine}. */
export type UpdateRoutine = z.infer<typeof UpdateRoutine>;

/** One execution of a routine, backed by the task it started. */
export const RoutineRun = z.object({
  routine_id: id,
  task_id: id,
  status: z.string().nullable(),
  started_at: z.string().min(1),
});
/** Inferred type of {@link RoutineRun}. */
export type RoutineRun = z.infer<typeof RoutineRun>;
