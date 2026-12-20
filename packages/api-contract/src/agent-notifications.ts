import { z } from 'zod';
import { Zod3Int } from './errors.js';
import { ErrorBody } from './model-selection.js';

const MINUTE_MAX = 1439;
const BATCH_WINDOW_MIN = 60;
const BATCH_WINDOW_MAX = 86400;
const TIMEZONE_MAX = 64;

const quietMinute = Zod3Int.min(0).max(MINUTE_MAX).nullable();
const batchWindow = Zod3Int.min(BATCH_WINDOW_MIN).max(BATCH_WINDOW_MAX);

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const AgentNotifications = z.object({
  agent_id: z.string().min(1),
  quiet_start_min: quietMinute,
  quiet_end_min: quietMinute,
  timezone: z.string().min(1).max(TIMEZONE_MAX),
  batch_window_secs: batchWindow,
  version: z.number().int().min(0),
});
export type AgentNotifications = z.infer<typeof AgentNotifications>;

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
export type SetAgentNotificationsRequest = z.infer<typeof SetAgentNotificationsRequest>;

export const InvalidNotificationsBody = ErrorBody.extend({
  code: z.literal('invalid_argument'),
  fields: z.record(z.string(), z.array(z.string())),
}).strict();
export type InvalidNotificationsBody = z.infer<typeof InvalidNotificationsBody>;

export const StaleNotificationsBody = ErrorBody.extend({
  code: z.literal('version_conflict'),
  notifications: AgentNotifications,
}).strict();
export type StaleNotificationsBody = z.infer<typeof StaleNotificationsBody>;
