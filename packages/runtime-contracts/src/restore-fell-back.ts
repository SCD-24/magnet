import { z } from 'zod';
import { ulid } from './ulid.js';

/**
 * Type of the event computer-runtime appends when a restore came up by a cold boot instead of
 * loading the snapshot: an unusable snapshot (fallback) or the routine identity renewal. The name
 * is imperfect, as a renewal is not a fallback; it is kept, not renamed, so the stored type and
 * its policies (migration 0340) stay as they are.
 */
export const RESTORE_FELL_BACK_EVENT = 'computer.restore_fell_back';

/**
 * Why a restore cold-booted: the computer-runtime `ColdBootReason` names. The five fallbacks lose
 * the guest's memory unexpectedly; `identity_renewal` is the routine refresh. A closed set: no
 * message, no path.
 */
export const RESTORE_FELL_BACK_REASONS = [
  'identity_renewal',
  'no_snapshot',
  'snapshot_refused',
  'snapshot_rejected',
  'after_consume',
  'owner_mismatch',
] as const;

/** The kind of VM that cold-booted, as stored in `computer.vm.kind`. */
export const RESTORE_FELL_BACK_KINDS = ['shared', 'isolated'] as const;

/**
 * Zod schema of the computer.restore_fell_back payload: `{vm_id, reason, kind, agent_id}`.
 * `agent_id` is null if and only if the VM is shared (the CHECK of `computer.vm`, migration 0028).
 */
export const restoreFellBackSchema = z
  .object({
    vm_id: ulid,
    reason: z.enum(RESTORE_FELL_BACK_REASONS),
    kind: z.enum(RESTORE_FELL_BACK_KINDS),
    agent_id: ulid.nullable(),
  })
  .refine((p) => (p.kind === 'shared') === (p.agent_id === null), {
    message: 'agent_id is null if and only if kind is shared',
    path: ['agent_id'],
  });

/** Payload of computer.restore_fell_back. */
export type RestoreFellBack = z.infer<typeof restoreFellBackSchema>;
