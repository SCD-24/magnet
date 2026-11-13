import { z } from 'zod';
import { ulid } from './ulid.js';

const MAX_ERROR_CLASS_LENGTH = 64;

/**
 * errorClass prefix of a tool.outcome whose call never ran (the Guard was unreachable, an approval
 * was denied or expired, the runtime refused it): such a row ends its tool.started and is not a
 * tool failure to learn from.
 */
export const NOT_RUN_CLASS_PREFIX = 'not_run:';

/** Zod schema of a tool call's shape: the tool and the sorted top-level input key names, never values. */
export const callShapeSchema = z.object({
  tool: z.string().min(1),
  program: z.string().optional(),
  subcommand: z.string().optional(),
  names: z.array(z.string()),
});

/** Shape of one tool call. */
export type CallShape = z.infer<typeof callShapeSchema>;

/**
 * Shape of a tool call for the event log: the tool ref plus the sorted top-level key names of the
 * input. Values are never included.
 * @param toolRef - the tool ref the model called.
 * @param _action - the action name; carried by toolOutcomePayloadSchema, not by the shape.
 * @param input - the model-written tool input; non-object inputs have no names.
 * @returns the call shape.
 */
export function callShapeOf(toolRef: string, _action: string, input: unknown): CallShape {
  const names =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? Object.keys(input).sort()
      : [];
  return { tool: toolRef, names };
}

/** Zod schema of the tool.outcome payload: one tool call's result, with its shape and no values. */
export const toolOutcomePayloadSchema = z.object({
  taskId: ulid,
  agentId: ulid,
  toolRef: z.string().min(1),
  action: z.string().min(1),
  requestId: ulid,
  decisionId: ulid.optional(),
  callShape: callShapeSchema,
  status: z.enum(['ok', 'error', 'blocked', 'denied', 'expired', 'cancelled']),
  errorClass: z.string().min(1).max(MAX_ERROR_CLASS_LENGTH),
  taint: z.array(z.string()),
  durationMs: z.number().int().nonnegative().optional(),
  resultBytes: z.number().int().nonnegative().optional(),
  selfReported: z.literal(true).optional(),
});

/** Payload of tool.outcome. */
export type ToolOutcomePayload = z.infer<typeof toolOutcomePayloadSchema>;
