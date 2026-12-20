import { z } from 'zod';
import { ulid } from './ulid.js';

export const TOOL_TARGET_VALUE_MAX_LENGTH = 2048;

export const toolTargetSchema = z.object({
  kind: z.enum(['path', 'url', 'command', 'point', 'keys', 'text_length', 'query', 'scroll']),
  value: z.string().max(TOOL_TARGET_VALUE_MAX_LENGTH),
});

export const toolStartedPayloadSchema = z.object({
  taskId: ulid,
  agentId: ulid,
  toolRef: z.string().min(1),
  action: z.string().min(1),
  requestId: ulid,
  target: toolTargetSchema.optional(),
});

export type ToolTarget = z.infer<typeof toolTargetSchema>;

export type ToolStartedPayload = z.infer<typeof toolStartedPayloadSchema>;
