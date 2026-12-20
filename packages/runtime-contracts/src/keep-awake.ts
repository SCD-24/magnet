import { z } from 'zod';
import { ulid } from './ulid.js';

export const KEEP_AWAKE_CHECK_DUE_EVENT = 'computer.keep_awake_check_due';
export const KEEP_AWAKE_NAME_MAX_LENGTH = 32;

export const keepAwakeCheckDueSchema = z.object({
  vm_id: ulid,
  agent_id: ulid,
  name: z.string().min(1).max(KEEP_AWAKE_NAME_MAX_LENGTH),
  task_id: ulid,
  check_at: z.number().int(),
});

export type KeepAwakeCheckDue = z.infer<typeof keepAwakeCheckDueSchema>;

export const KEEP_AWAKE_AUTO_RENEWED_EVENT = 'computer.keep_awake_auto_renewed';

export const keepAwakeAutoRenewedSchema = z.object({
  vm_id: ulid,
  agent_id: ulid,
  name: z.string().min(1).max(KEEP_AWAKE_NAME_MAX_LENGTH),
  task_id: ulid,
  previous_check_at: z.number().int(),
  check_at: z.number().int(),
  renewals: z.number().int().min(1),
});

export type KeepAwakeAutoRenewed = z.infer<typeof keepAwakeAutoRenewedSchema>;
