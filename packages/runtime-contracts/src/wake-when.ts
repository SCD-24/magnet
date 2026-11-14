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

/** Type of the event computer-runtime appends per agent when a cold boot replays its programs. */
export const PROGRAMS_RESTORED_EVENT = 'computer.programs_restored';

/**
 * Failure reason computer-runtime gives a program it did not start again because it was already
 * restarted the maximum number of times in the window. Mirrors CAP_REACHED in its replay.rs.
 */
export const PROGRAM_RESTART_CAP_REACHED = 'restart_cap_reached';

/** Zod schema of one program a cold boot could not start again. */
export const programRestoreFailureSchema = z.object({
  /** Program name, as the agent gave it: untrusted text. */
  name: z.string(),
  /** Why it was not started again. */
  reason: z.string(),
});

/** Zod schema of the computer.programs_restored payload (snake_case, as computer-runtime writes it). */
export const programsRestoredSchema = z.object({
  vm_id: ulid,
  agent_id: ulid,
  /** Names of the programs started again: untrusted text. */
  restored: z.array(z.string()),
  failed: z.array(programRestoreFailureSchema),
  /** The latest task that started one of the programs. */
  previous_task_id: ulid,
});

/** Payload of computer.programs_restored. */
export type ProgramsRestored = z.infer<typeof programsRestoredSchema>;
