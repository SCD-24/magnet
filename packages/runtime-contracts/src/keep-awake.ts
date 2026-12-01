import { z } from 'zod';
import { ulid } from './ulid.js';

/** Type of the event computer-runtime appends when a keep-awake check of a background program is due. */
export const KEEP_AWAKE_CHECK_DUE_EVENT = 'computer.keep_awake_check_due';
/** Max length of the agent-chosen program name. */
export const KEEP_AWAKE_NAME_MAX_LENGTH = 32;

/** Zod schema of the computer.keep_awake_check_due payload. */
export const keepAwakeCheckDueSchema = z.object({
  vm_id: ulid,
  agent_id: ulid,
  /** Agent-chosen program name: untrusted text. */
  name: z.string().min(1).max(KEEP_AWAKE_NAME_MAX_LENGTH),
  /** The task that started or last renewed the program. */
  task_id: ulid,
  /** Epoch seconds of the check. */
  check_at: z.number().int(),
});

/** Payload of computer.keep_awake_check_due. */
export type KeepAwakeCheckDue = z.infer<typeof keepAwakeCheckDueSchema>;

/** Type of the event computer-runtime appends with each keep-awake renewal made without the agent. */
export const KEEP_AWAKE_AUTO_RENEWED_EVENT = 'computer.keep_awake_auto_renewed';

/** Zod schema of the computer.keep_awake_auto_renewed payload (metadata only, never log content). */
export const keepAwakeAutoRenewedSchema = z.object({
  vm_id: ulid,
  agent_id: ulid,
  /** Agent-chosen program name: untrusted text. */
  name: z.string().min(1).max(KEEP_AWAKE_NAME_MAX_LENGTH),
  /** The task that started or last renewed the program. */
  task_id: ulid,
  /** Epoch seconds the check was due. */
  previous_check_at: z.number().int(),
  /** Epoch seconds of the renewed check. */
  check_at: z.number().int(),
  /** Renewals made without the agent since its last explicit one, this one included. */
  renewals: z.number().int().min(1),
});

/** Payload of computer.keep_awake_auto_renewed. */
export type KeepAwakeAutoRenewed = z.infer<typeof keepAwakeAutoRenewedSchema>;
