import { z } from 'zod';
import { ulid } from './ulid.js';

/** Type of the event computer-runtime appends when a snapshot restore came up by a cold boot. */
export const RESTORE_FELL_BACK_EVENT = 'computer.restore_fell_back';

/**
 * Why a restore fell back to a cold boot: the computer-runtime `ColdBootReason` names, except the
 * routine `identity_renewal`, which appends no event. A closed set: no message, no path.
 */
export const RESTORE_FELL_BACK_REASONS = [
  'no_snapshot',
  'snapshot_refused',
  'snapshot_rejected',
  'after_consume',
  'owner_mismatch',
] as const;

/** Zod schema of the computer.restore_fell_back payload. */
export const restoreFellBackSchema = z.object({
  vm_id: ulid,
  reason: z.enum(RESTORE_FELL_BACK_REASONS),
});

/** Payload of computer.restore_fell_back. */
export type RestoreFellBack = z.infer<typeof restoreFellBackSchema>;
