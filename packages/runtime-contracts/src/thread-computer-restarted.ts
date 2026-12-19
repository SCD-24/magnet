import { z } from 'zod';
import { ulid } from './ulid.js';

/** Which notice a restart gets: an unexpected loss of the guest's memory, or the routine renewal. */
export const THREAD_COMPUTER_RESTARTED_KINDS = ['fallback', 'routine'] as const;

/**
 * Zod schema of the thread.computer_restarted payload: agent-runtime appends it to a 1:1 thread
 * when the user's computer cold-booted. No reason code, no vm id and no text: the web app owns the
 * wording. `sourceEventId` is the computer.restore_fell_back event it answers (idempotency).
 */
export const threadComputerRestartedPayloadSchema = z
  .object({
    threadId: ulid,
    kind: z.enum(THREAD_COMPUTER_RESTARTED_KINDS),
    sourceEventId: ulid,
  })
  .strict();

/** Payload of thread.computer_restarted. */
export type ThreadComputerRestartedPayload = z.infer<typeof threadComputerRestartedPayloadSchema>;
