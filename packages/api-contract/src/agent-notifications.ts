import { z } from 'zod';
import { Zod3Int } from './errors.js';
import { ErrorBody } from './model-selection.js';

/** Highest minute-of-day (23:59). */
const MINUTE_MAX = 1439;
/** Smallest allowed batch window, in seconds. */
const BATCH_WINDOW_MIN = 60;
/** Largest allowed batch window, in seconds (24 hours). */
const BATCH_WINDOW_MAX = 86400;
/** Maximum IANA timezone name length. */
const TIMEZONE_MAX = 64;

const quietMinute = Zod3Int.min(0).max(MINUTE_MAX).nullable();
const batchWindow = Zod3Int.min(BATCH_WINDOW_MIN).max(BATCH_WINDOW_MAX);

/** True when `tz` is an IANA timezone name the runtime recognises. */
function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-agent notification settings as GET and PUT /v1/agents/{id}/notifications return them.
 * `version` is 0 while no settings are stored yet (defaults), then increments on every save.
 */
export const AgentNotifications = z.object({
  agent_id: z.string().min(1),
  quiet_start_min: quietMinute,
  quiet_end_min: quietMinute,
  timezone: z.string().min(1).max(TIMEZONE_MAX),
  batch_window_secs: batchWindow,
  version: z.number().int().min(0),
});
/** Inferred type of {@link AgentNotifications}. */
export type AgentNotifications = z.infer<typeof AgentNotifications>;

/**
 * Unrefined request fields for PUT /v1/agents/{id}/notifications; servers may extend them.
 * All fields are required; quiet bounds are nullable, not optional.
 */
export const SetAgentNotificationsFields = z.object({
  quiet_start_min: quietMinute,
  quiet_end_min: quietMinute,
  timezone: z
    .string()
    .min(1)
    .max(TIMEZONE_MAX)
    .refine(isValidTimezone, { error: 'invalid timezone' }),
  batch_window_secs: batchWindow,
  expected_version: Zod3Int.min(0),
});

/**
 * Request body for PUT /v1/agents/{id}/notifications. Strict; quiet_start_min and
 * quiet_end_min must both be set or both be null.
 */
export const SetAgentNotificationsRequest = SetAgentNotificationsFields.strict().superRefine(
  (value, ctx) => {
    if ((value.quiet_start_min === null) !== (value.quiet_end_min === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['quiet_start_min'],
        message: 'quiet_start_min and quiet_end_min must be set together',
      });
    }
  },
);
/** Inferred type of {@link SetAgentNotificationsRequest}. */
export type SetAgentNotificationsRequest = z.infer<typeof SetAgentNotificationsRequest>;

/** 400 body: validation failed; `fields` maps a request field to its error messages. Strict. */
export const InvalidNotificationsBody = ErrorBody.extend({
  code: z.literal('invalid_argument'),
  fields: z.record(z.string(), z.array(z.string())),
}).strict();
/** Inferred type of {@link InvalidNotificationsBody}. */
export type InvalidNotificationsBody = z.infer<typeof InvalidNotificationsBody>;

/** 409 body: the expected version was stale; carries the current settings. Strict. */
export const StaleNotificationsBody = ErrorBody.extend({
  code: z.literal('version_conflict'),
  notifications: AgentNotifications,
}).strict();
/** Inferred type of {@link StaleNotificationsBody}. */
export type StaleNotificationsBody = z.infer<typeof StaleNotificationsBody>;
