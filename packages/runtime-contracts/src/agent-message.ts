import { z } from 'zod';

import { ulid } from './ulid.js';

/** Max UTF-8 size in bytes of an agent message's text. */
export const MAX_AGENT_MESSAGE_TEXT_BYTES = 16384;
/** Max length of a sender-scoped agent message idempotency key. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** Zod schema of an agent message priority. */
export const agentPrioritySchema = z.enum(['normal', 'high']);

/**
 * Zod schema of one agent-to-agent message (mirrors proto runtime.v1.AgentMessage).
 * Stored in runtime.agent_message; its agent.message event row has trust='untrusted' and
 * source='agent:<senderAgentId>'. `text` is LLM-written and untrusted.
 */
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
      message: `text exceeds ${MAX_AGENT_MESSAGE_TEXT_BYTES} bytes`,
    }),
  priority: agentPrioritySchema.default('normal'),
});

/** An agent-to-agent message. */
export type AgentMessage = z.infer<typeof agentMessageSchema>;

/**
 * Zod schema of the agent.message event payload: the envelope minus `text` (which lives only
 * in runtime.agent_message, never in the event payload), with `id` carried as `messageId`.
 * The event row has trust='untrusted' and source='agent:<senderAgentId>'.
 */
export const agentMessageEventPayloadSchema = agentMessageSchema
  .omit({ id: true, text: true })
  .extend({ messageId: ulid });

/** Payload of agent.message. */
export type AgentMessageEventPayload = z.infer<typeof agentMessageEventPayloadSchema>;

/** Tool ref of the built-in send_agent_message tool (the Guard rule scope and `tool_ref`). */
export const AGENT_MESSAGE_TOOL_REF = 'magnet.send_agent_message';
/** Model-facing name of the built-in send_agent_message tool. */
export const AGENT_MESSAGE_TOOL_NAME = 'send_agent_message';
/** Max length of the recipient handle in a send_agent_message call. */
export const MAX_AGENT_HANDLE_LENGTH = 64;

/**
 * Zod schema of the send_agent_message tool input as written by the model. `recipient` is an
 * owner-scoped agent handle (optionally with a leading `@`). `text` is LLM-written and untrusted.
 */
export const agentMessageToolInputSchema = z.object({
  recipient: z.string().trim().min(1).max(MAX_AGENT_HANDLE_LENGTH),
  text: agentMessageSchema.shape.text,
  in_reply_to: ulid.nullish(),
  priority: agentPrioritySchema.nullish(),
});

/** Parsed send_agent_message tool input. */
export type AgentMessageToolInput = z.infer<typeof agentMessageToolInputSchema>;

/** JSON Schema of the send_agent_message tool input, exposed to the model. */
export const AGENT_MESSAGE_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    recipient: {
      type: 'string',
      description: "Handle of another of the user's own agents (e.g. @researcher).",
    },
    text: { type: 'string', description: 'The message to send.' },
    in_reply_to: { type: 'string', description: 'Id of the message this replies to.' },
    priority: { type: 'string', enum: ['normal', 'high'] },
  },
  required: ['recipient', 'text'],
  additionalProperties: false,
} as const;
