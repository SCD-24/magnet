import { z } from 'zod';
import { ulid } from './ulid.js';

const MAX_ERROR_CLASS_LENGTH = 64;

export const NOT_RUN_CLASS_PREFIX = 'not_run:';

export const callShapeSchema = z.object({
  tool: z.string().min(1),
  program: z.string().optional(),
  subcommand: z.string().optional(),
  names: z.array(z.string()),
});

export type CallShape = z.infer<typeof callShapeSchema>;

export function callShapeOf(toolRef: string, _action: string, input: unknown): CallShape {
  const names =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? Object.keys(input).sort()
      : [];
  return { tool: toolRef, names };
}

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

export type ToolOutcomePayload = z.infer<typeof toolOutcomePayloadSchema>;
