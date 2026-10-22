import { z } from 'zod';

import { ulid } from './ulid.js';

/** Max UTF-8 size in bytes of an agent message's text. */
export const MAX_AGENT_MESSAGE_TEXT_BYTES = 16384;
/** Max length of a sender-scoped agent message idempotency key. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/**
 * Why a message was refused at send or dropped at delivery. `taint_held` and `guard_denied` are
 * Policy Guard outcomes of an agent-to-agent wake that did not run: held for approval because
 * the sender's turn was based on web content, or refused by policy. `guard_unavailable` is a
 * room wake the runtime gave up on after the Guard stayed unreachable past the retry cap: it
 * fails closed (the recipient is never woken) and the reply stays posted.
 */
export const AGENT_MESSAGE_DROP_REASONS = [
  'hop_limit',
  'wake_limit',
  'fanout_limit',
  'rate_limit',
  'taint_held',
  'guard_denied',
  'guard_unavailable',
] as const;

/** Tunable caps on agent messaging (runtime config overrides each; see agent-runtime config). */
export interface AgentMessageLimits {
  /** Highest hop a message may carry; a send that would exceed it is refused. */
  maxHops: number;
  /** Max recipient tasks woken per conversation (correlation id) by agent messages. */
  maxWakesPerCorrelation: number;
  /** Max messages one sender task may send. */
  maxFanOutPerTask: number;
  /** Max messages one user's agents may send per rolling hour. */
  maxPerUserPerHour: number;
}

/** Default agent messaging caps. */
export const DEFAULT_AGENT_MESSAGE_LIMITS: AgentMessageLimits = {
  maxHops: 3,
  maxWakesPerCorrelation: 10,
  maxFanOutPerTask: 5,
  maxPerUserPerHour: 200,
};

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
  /** Set for a room message: the room id, equal to threadId. Absent for a direct message. */
  roomId: ulid.optional(),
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
  .extend({
    messageId: ulid,
    /** Guard taint labels of the sender's turn, carried to the woken task; absent = []. */
    taint: z.array(z.string()).optional(),
  });

/** Payload of agent.message. */
export type AgentMessageEventPayload = z.infer<typeof agentMessageEventPayloadSchema>;

/**
 * Zod schema of the agent.message.dropped event payload. The event is a system event
 * (source 'agent-runtime') recording a message a cap refused at send or dropped at delivery;
 * it never carries the message text. `messageId` is set only for a delivery drop.
 */
export const agentMessageDroppedPayloadSchema = z.object({
  reason: z.enum(AGENT_MESSAGE_DROP_REASONS),
  stage: z.enum(['send', 'delivery']),
  userId: ulid,
  senderAgentId: ulid,
  recipientAgentId: ulid,
  senderTaskId: ulid,
  correlationId: ulid.optional(),
  messageId: ulid.optional(),
  /** The room (conversation) thread the drop happened in; set by the room reply router so the web app can show the note there. */
  threadId: ulid.optional(),
  hop: z.number().int().min(0),
  limit: z.number().int().min(0),
  /**
   * The agents held by ONE pause row. A hop_limit row names every held agent of the reply
   * (recipientAgentId is the first); a wake_limit row names only its own recipient
   * ([recipientAgentId]) because the wake cap is checked per wake, so one reply can leave several
   * wake_limit rows. Consumers (the web client's merged pause note and the Continue/resume path)
   * MUST take the UNION of heldAgentIds (plus recipientAgentId) across ALL pause rows of a chain.
   * Absent on older events.
   */
  heldAgentIds: z.array(ulid).min(1).optional(),
  /** The Guard approval a `taint_held` room wake waits on; approving it wakes the recipient. */
  approvalId: ulid.optional(),
});

/** Payload of agent.message.dropped. */
export type AgentMessageDroppedPayload = z.infer<typeof agentMessageDroppedPayloadSchema>;

/** Tool ref of the built-in send_agent_message tool (the Guard rule scope and `tool_ref`). */
export const AGENT_MESSAGE_TOOL_REF = 'magnet.send_agent_message';
/** Model-facing name of the built-in send_agent_message tool. */
export const AGENT_MESSAGE_TOOL_NAME = 'send_agent_message';
/** Max length of the recipient handle in a send_agent_message call. */
export const MAX_AGENT_HANDLE_LENGTH = 64;

/** Max recipients of one room send_agent_message call (a room has at most 8 agent members). */
export const MAX_ROOM_MESSAGE_RECIPIENTS = 8;

const handleSchema = z.string().trim().min(1).max(MAX_AGENT_HANDLE_LENGTH);

function addressedOneWay(v: {
  recipient?: string | null;
  room?: boolean | null;
  to?: string[] | null;
}): boolean {
  const hasRecipient = v.recipient !== undefined && v.recipient !== null;
  const hasTo = v.to !== undefined && v.to !== null;
  return v.room === true ? hasTo && !hasRecipient : hasRecipient && !hasTo;
}

/**
 * Zod schema of the send_agent_message tool input as written by the model. A direct message sets
 * `recipient`, an owner-scoped agent handle (optionally with a leading `@`). A room message sets
 * `room: true` and `to`, the handles of room members, and is sent from a task in that room.
 * `text` is LLM-written and untrusted.
 */
export const agentMessageToolInputSchema = z
  .object({
    recipient: handleSchema.nullish(),
    room: z.boolean().nullish(),
    to: z.array(handleSchema).min(1).max(MAX_ROOM_MESSAGE_RECIPIENTS).nullish(),
    text: agentMessageSchema.shape.text,
    in_reply_to: ulid.nullish(),
    priority: agentPrioritySchema.nullish(),
  })
  .refine(addressedOneWay, {
    message: 'set recipient for a direct message, or room: true with to for a room message',
  });

/** Parsed send_agent_message tool input. */
export type AgentMessageToolInput = z.infer<typeof agentMessageToolInputSchema>;

/** JSON Schema of the send_agent_message tool input, exposed to the model. */
export const AGENT_MESSAGE_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    recipient: {
      type: 'string',
      description:
        "Handle of another of the user's own agents (e.g. @researcher). Omit for a room message.",
    },
    room: {
      type: 'boolean',
      description:
        'Set true, with `to`, to send to members of the room this task is running in. ' +
        'Each recipient is woken with its own task in the room.',
    },
    to: {
      type: 'array',
      items: { type: 'string' },
      description: 'Room message only: handles of the room members to address (e.g. @critic).',
    },
    text: { type: 'string', description: 'The message to send.' },
    in_reply_to: { type: 'string', description: 'Id of the message this replies to.' },
    priority: { type: 'string', enum: ['normal', 'high'] },
  },
  required: ['text'],
  additionalProperties: false,
} as const;
