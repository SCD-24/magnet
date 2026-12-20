import { z } from 'zod';

import { originFieldSchema } from './provenance.js';
import { ulid } from './ulid.js';

export const MAX_AGENT_MESSAGE_TEXT_BYTES = 16384;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

export const AGENT_MESSAGE_DROP_REASONS = [
  'hop_limit',
  'wake_limit',
  'fanout_limit',
  'rate_limit',
  'taint_held',
  'guard_denied',
  'guard_unavailable',
  'no_active_version',
  'wake_coalesced',
  'recipient_opted_out',
] as const;

export interface AgentMessageLimits {
  maxHops: number;
  maxWakesPerCorrelation: number;
  maxFanOutPerTask: number;
  maxPerUserPerHour: number;
}

export const DEFAULT_AGENT_MESSAGE_LIMITS: AgentMessageLimits = {
  maxHops: 3,
  maxWakesPerCorrelation: 10,
  maxFanOutPerTask: 5,
  maxPerUserPerHour: 200,
};

export interface WorkItemWakeLimits {
  maxWakesPerItem: number;
  maxWakesPerRecipient: number;
  wakeWindowHours: number;
}

export const DEFAULT_WORK_ITEM_WAKE_LIMITS: WorkItemWakeLimits = {
  maxWakesPerItem: 0,
  maxWakesPerRecipient: 0,
  wakeWindowHours: 24,
};

export const AGENT_MESSAGE_KINDS = ['message', 'delegation', 'delegation_result'] as const;

export const agentPrioritySchema = z.enum(['normal', 'high']);

export const agentMessageSchema = z.object({
  id: ulid,
  userId: ulid,
  senderAgentId: ulid,
  recipientAgentId: ulid,
  threadId: ulid,
  correlationId: ulid,
  inReplyTo: ulid.optional(),
  idempotencyKey: z.string().min(1).max(MAX_IDEMPOTENCY_KEY_LENGTH),
  hop: z.number().int().min(0),
  senderTaskId: ulid,
  text: z
    .string()
    .min(1)
    .refine((t) => new TextEncoder().encode(t).length <= MAX_AGENT_MESSAGE_TEXT_BYTES, {
      error: `text exceeds ${MAX_AGENT_MESSAGE_TEXT_BYTES} bytes`,
    }),
  priority: agentPrioritySchema.default('normal'),
  roomId: ulid.optional(),
});

export type AgentMessage = z.infer<typeof agentMessageSchema>;

export const agentMessageEventPayloadSchema = agentMessageSchema
  .omit({ id: true, text: true })
  .extend({
    messageId: ulid,
    taint: z.array(z.string()).optional(),
    origin: originFieldSchema,
    senderThreadId: ulid.optional(),
    kind: z.enum(AGENT_MESSAGE_KINDS).optional(),
  });

export type AgentMessageEventPayload = z.infer<typeof agentMessageEventPayloadSchema>;

export const agentMessageDroppedPayloadSchema = z.object({
  reason: z.enum(AGENT_MESSAGE_DROP_REASONS),
  stage: z.enum(['send', 'delivery']),
  userId: ulid,
  senderAgentId: ulid,
  recipientAgentId: ulid,
  senderTaskId: ulid,
  correlationId: ulid.optional(),
  messageId: ulid.optional(),
  threadId: ulid.optional(),
  hop: z.number().int().min(0),
  limit: z.number().int().min(0),
  heldAgentIds: z.array(ulid).min(1).optional(),
  approvalId: ulid.optional(),
  workItemId: ulid.optional(),
});

export type AgentMessageDroppedPayload = z.infer<typeof agentMessageDroppedPayloadSchema>;

export const AGENT_MESSAGE_TOOL_REF = 'magnet.send_agent_message';
export const AGENT_MESSAGE_TOOL_NAME = 'send_agent_message';
export const MAX_AGENT_HANDLE_LENGTH = 64;

export const ROOM_MAX_AGENTS = 8;

export function effectiveRoomHops(maxHops: number, agentCount: number): number {
  return Math.min(Math.max(maxHops, agentCount), ROOM_MAX_AGENTS);
}

const MENTION_HYPHEN_LOOKALIKES = /[\u2010\u2011\u2012\u2212\uFE63\uFF0D]/g;

export function normalizeMentionHyphens(text: string): string {
  return text.replace(MENTION_HYPHEN_LOOKALIKES, '-');
}

const handleSchema = z.string().trim().min(1).max(MAX_AGENT_HANDLE_LENGTH);

export const agentMessageToolInputSchema = z.object({
  recipient: handleSchema,
  text: agentMessageSchema.shape.text,
  in_reply_to: ulid.nullish(),
  priority: agentPrioritySchema.nullish(),
});

export type AgentMessageToolInput = z.infer<typeof agentMessageToolInputSchema>;

export const AGENT_MESSAGE_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    recipient: {
      type: 'string',
      description: "Handle of another of the user's own agents (e.g. @researcher).",
    },
    text: { type: 'string', description: 'The message to send.' },
    in_reply_to: {
      type: 'string',
      description:
        'Id of the message this replies to. Optional: your final answer is returned to the sender automatically.',
    },
    priority: { type: 'string', enum: ['normal', 'high'] },
  },
  required: ['recipient', 'text'],
  additionalProperties: false,
} as const;
