import { z } from 'zod';
import { ulid } from './ulid.js';

/**
 * Zod schema of the tool.started payload: one tool call about to run. Carries the same requestId
 * as the call's tool.outcome so a reader can pair start with finish; never input values.
 */
export const toolStartedPayloadSchema = z.object({
  taskId: ulid,
  agentId: ulid,
  toolRef: z.string().min(1),
  action: z.string().min(1),
  requestId: ulid,
});

/** Payload of tool.started. */
export type ToolStartedPayload = z.infer<typeof toolStartedPayloadSchema>;
