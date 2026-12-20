import { z } from 'zod';
import { ulid } from './ulid.js';

export const THREAD_COMPUTER_RESTARTED_KINDS = ['fallback', 'routine'] as const;

export const threadComputerRestartedPayloadSchema = z
  .object({
    threadId: ulid,
    kind: z.enum(THREAD_COMPUTER_RESTARTED_KINDS),
    sourceEventId: ulid,
  })
  .strict();

export type ThreadComputerRestartedPayload = z.infer<typeof threadComputerRestartedPayloadSchema>;
