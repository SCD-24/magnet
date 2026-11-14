import { z } from 'zod';
import { ulid } from './ulid.js';

/** Type of the event computer-runtime appends when a registered wake_when wake fires. */
export const WAKE_FIRED_EVENT = 'computer.wake_fired';
/** Max length of the agent-written note (CHECK on computer.agent_wake.note, 0154). */
export const WAKE_NOTE_MAX_LENGTH = 500;

/** Zod schema of a wake kind: a plain timer, or waiting on a background program. */
export const wakeKindSchema = z.enum(['timer', 'program']);

/** Wake kind. */
export type WakeKind = z.infer<typeof wakeKindSchema>;

/**
 * Zod schema of why a wake fired. A cancelled wake emits no event, so 'cancelled' (a stored
 * fired_reason) is not a fired reason here.
 */
export const wakeFiredReasonSchema = z.enum(['condition', 'timeout', 'vm_restarted']);

/** Why a wake fired. */
export type WakeFiredReason = z.infer<typeof wakeFiredReasonSchema>;

/** Zod schema of the computer.wake_fired payload. */
export const wakeFiredSchema = z.object({
  wakeId: ulid,
  vmId: ulid,
  agentId: ulid,
  /** The task that registered the wake. */
  taskId: ulid,
  kind: wakeKindSchema,
  reason: wakeFiredReasonSchema,
  /** Epoch seconds the wake fired. */
  firedAt: z.number().int(),
  /** Agent-written note: untrusted text. */
  note: z.string().max(WAKE_NOTE_MAX_LENGTH),
});

/** Payload of computer.wake_fired. */
export type WakeFired = z.infer<typeof wakeFiredSchema>;
