import { z } from 'zod';
import { ulid } from './ulid.js';

export const WAKE_FIRED_EVENT = 'computer.wake_fired';
export const WAKE_NOTE_MAX_LENGTH = 500;

export const wakeKindSchema = z.enum(['timer', 'program']);

export type WakeKind = z.infer<typeof wakeKindSchema>;

export const wakeFiredReasonSchema = z.enum(['condition', 'timeout', 'vm_restarted']);

export type WakeFiredReason = z.infer<typeof wakeFiredReasonSchema>;

export const wakeFiredSchema = z.object({
  wakeId: ulid,
  vmId: ulid,
  agentId: ulid,
  taskId: ulid,
  kind: wakeKindSchema,
  reason: wakeFiredReasonSchema,
  firedAt: z.number().int(),
  note: z.string().max(WAKE_NOTE_MAX_LENGTH),
});

export type WakeFired = z.infer<typeof wakeFiredSchema>;

export const PROGRAMS_RESTORED_EVENT = 'computer.programs_restored';

export const PROGRAM_RESTART_CAP_REACHED = 'restart_cap_reached';

export const programRestoreFailureSchema = z.object({
  name: z.string(),
  reason: z.string(),
});

export const programsRestoredSchema = z.object({
  vm_id: ulid,
  agent_id: ulid,
  restored: z.array(z.string()),
  failed: z.array(programRestoreFailureSchema),
  previous_task_id: ulid,
});

export type ProgramsRestored = z.infer<typeof programsRestoredSchema>;
