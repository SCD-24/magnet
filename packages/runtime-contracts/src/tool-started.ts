import { z } from 'zod';
import { ulid } from './ulid.js';

/**
 * Longest display value of a tool target. Sized above a 1024-char path plus a short pattern, so a
 * long valid target does not fail the whole tool.started parse and drop the event.
 */
export const TOOL_TARGET_VALUE_MAX_LENGTH = 2048;

/**
 * Zod schema of the tool target: what a call acts on, as one short display string. It may include
 * input values such as paths, commands and queries.
 */
export const toolTargetSchema = z.object({
  kind: z.enum(['path', 'url', 'command', 'point', 'keys', 'text_length', 'query', 'scroll']),
  value: z.string().max(TOOL_TARGET_VALUE_MAX_LENGTH),
});

/**
 * Zod schema of the tool.started payload: one tool call about to run. Carries the same requestId
 * as the call's tool.outcome so a reader can pair start with finish. Input values appear only in
 * the bounded target summary (paths, commands, queries), with secrets masked on a best-effort
 * basis; it is not for model context or the memory brain.
 */
export const toolStartedPayloadSchema = z.object({
  taskId: ulid,
  agentId: ulid,
  toolRef: z.string().min(1),
  action: z.string().min(1),
  requestId: ulid,
  target: toolTargetSchema.optional(),
});

/** Tool target carried by tool.started. */
export type ToolTarget = z.infer<typeof toolTargetSchema>;

/** Payload of tool.started. */
export type ToolStartedPayload = z.infer<typeof toolStartedPayloadSchema>;
