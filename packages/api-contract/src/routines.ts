import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

const ROUTINE_NAME_MAX = 120;
const ROUTINE_CRON_MAX = 256;
const ROUTINE_TIMEZONE_MAX = 64;
const ROUTINE_PROMPT_MAX = 16384;

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isValidCron(expr: string): boolean {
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

export const RoutineKind = z.enum(['schedule', 'event']);
export type RoutineKind = z.infer<typeof RoutineKind>;

export const RoutineDelivery = z.enum(['chat', 'room', 'runs']);
export type RoutineDelivery = z.infer<typeof RoutineDelivery>;

const ROOM_ID_REQUIRED = 'delivery_room_id is required for room delivery';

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
  spec_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type Routine = z.infer<typeof Routine>;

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
export type CreateRoutine = z.infer<typeof CreateRoutine>;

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
export type UpdateRoutine = z.infer<typeof UpdateRoutine>;

export const RoutineRun = z.object({
  routine_id: id,
  task_id: id,
  status: z.string().nullable(),
  started_at: z.string().min(1),
});
export type RoutineRun = z.infer<typeof RoutineRun>;
