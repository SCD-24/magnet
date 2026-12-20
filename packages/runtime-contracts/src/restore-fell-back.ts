import { z } from 'zod';
import { ulid } from './ulid.js';

export const RESTORE_FELL_BACK_EVENT = 'computer.restore_fell_back';

export const RESTORE_FELL_BACK_REASONS = [
  'identity_renewal',
  'no_snapshot',
  'snapshot_refused',
  'snapshot_rejected',
  'after_consume',
  'owner_mismatch',
] as const;

export const RESTORE_FELL_BACK_KINDS = ['shared', 'isolated'] as const;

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

export type RestoreFellBack = z.infer<typeof restoreFellBackSchema>;
