import { z } from 'zod';

import { originFieldSchema } from './provenance.js';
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
 * fails closed (the recipient is never woken) and the reply stays posted. `no_active_version` is a
 * work-item wake whose recipient has no readable active definition version: no task can be
 * created for it, so that one recipient is skipped and the others are still woken.
 * `wake_coalesced` is a work-item wake skipped because the recipient still has an unfinished wake
 * task for the item: that task was shown the item at its own wake and does not see this change.
 * `recipient_opted_out` is a work-item wake skipped because the recipient's active definition has
 * no `work_item` tool (the owner removed it): the agent is not woken, the state the actor set is kept.
 */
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

/**
 * Tunable caps on the wakes work-item transitions cause (runtime config overrides each). A cap of
 * 0 means no cap: that scope is never counted or refused.
 */
export interface WorkItemWakeLimits {
  /** Max wakes all transitions of one work item may cause inside the window; 0 = no cap. */
  maxWakesPerItem: number;
  /** Max wakes one agent may get from work-item transitions inside the window; 0 = no cap. */
  maxWakesPerRecipient: number;
  /** Length, in hours, of the rolling window both caps count over. */
  wakeWindowHours: number;
}

/** Default work-item wake caps (ADR 0003): both off (0); an operator may set a cap again. */
export const DEFAULT_WORK_ITEM_WAKE_LIMITS: WorkItemWakeLimits = {
  maxWakesPerItem: 0,
  maxWakesPerRecipient: 0,
  wakeWindowHours: 24,
};

/** Kinds of agent message; absent on an agent.message event means 'message'. */
export const AGENT_MESSAGE_KINDS = ['message', 'delegation', 'delegation_result'] as const;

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
      error: `text exceeds ${MAX_AGENT_MESSAGE_TEXT_BYTES} bytes`,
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
    /** Where the sender's turn read its content; display only, absent on older events. */
    origin: originFieldSchema,
    /** Thread of the sender's task; the recipient's answer is returned there. Absent on older events. */
    senderThreadId: ulid.optional(),
    /** Message kind; absent on older events = 'message'. */
    kind: z.enum(AGENT_MESSAGE_KINDS).optional(),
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
  /**
   * The work item whose transition this wake was for (a held or dropped work-item wake). Approving
   * its Guard card does not wake the recipient, so the note says so (ADR 0003, "A held wake").
   */
  workItemId: ulid.optional(),
});

/** Payload of agent.message.dropped. */
export type AgentMessageDroppedPayload = z.infer<typeof agentMessageDroppedPayloadSchema>;

/** Tool ref of the built-in send_agent_message tool (the Guard rule scope and `tool_ref`). */
export const AGENT_MESSAGE_TOOL_REF = 'magnet.send_agent_message';
/** Model-facing name of the built-in send_agent_message tool. */
export const AGENT_MESSAGE_TOOL_NAME = 'send_agent_message';
/** Max length of the recipient handle in a send_agent_message call. */
export const MAX_AGENT_HANDLE_LENGTH = 64;

/** Max agents in a room (its members). */
export const ROOM_MAX_AGENTS = 8;

/**
 * The hop limit a room handoff gets: at least one turn per agent, capped at ROOM_MAX_AGENTS.
 * Direct sends keep maxHops.
 * @param maxHops - the configured hop limit.
 * @param agentCount - the number of agents in the room.
 */
export function effectiveRoomHops(maxHops: number, agentCount: number): number {
  return Math.min(Math.max(maxHops, agentCount), ROOM_MAX_AGENTS);
}

/** Unicode hyphen and minus look-alikes that models write in place of ASCII '-' in handles. */
const MENTION_HYPHEN_LOOKALIKES = /[\u2010\u2011\u2012\u2212\uFE63\uFF0D]/g;

/**
 * Replaces the Unicode hyphen and minus look-alikes that models write in agent handles with
 * ASCII '-'. Each replaced character is one UTF-16 unit, so offsets are preserved. En dash and
 * em dash are prose punctuation and are left unchanged.
 * @param text - the text to normalise.
 * @returns the text with each look-alike hyphen replaced by '-'.
 */
export function normalizeMentionHyphens(text: string): string {
  return text.replace(MENTION_HYPHEN_LOOKALIKES, '-');
}

const handleSchema = z.string().trim().min(1).max(MAX_AGENT_HANDLE_LENGTH);

/**
 * Zod schema of the send_agent_message tool input as written by the model. `recipient` is an
 * owner-scoped agent handle (optionally with a leading `@`). Keys the schema does not declare
 * are stripped. `text` is LLM-written and untrusted.
 */
export const agentMessageToolInputSchema = z.object({
  recipient: handleSchema,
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
