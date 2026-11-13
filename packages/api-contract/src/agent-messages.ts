import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

/** Discriminator of an agent-to-agent message item in thread history and on the stream. */
const AGENT_MESSAGE_ITEM_TYPE = 'agent_message';

/** Kinds of agent-to-agent message item; mirrors runtime.agent_message.kind. */
const AGENT_MESSAGE_ITEM_KINDS = ['message', 'delegation', 'delegation_result'] as const;

/**
 * One agent-to-agent message as GET /v1/threads/{id}/events and the /v1/stream event frames
 * return it. `id` is the id of the underlying agent.message event, so it orders and pages with
 * the other thread events and dedupes a history row against its live stream frame. `text` is
 * LLM-written and untrusted: clients must render it as plain text only.
 */
export const AgentMessageItem = z.object({
  type: z.literal(AGENT_MESSAGE_ITEM_TYPE),
  id: z.string().min(1),
  thread_id: z.string().min(1),
  sender_agent_id: z.string().min(1),
  recipient_agent_id: z.string().min(1),
  correlation_id: z.string().min(1),
  hop: z.number().int().min(0),
  /** Set for a room message (equals thread_id); absent for a direct message. */
  room_id: z.string().min(1).optional(),
  /** The thread the sender's task ran in; absent on older rows and when unknown. */
  sender_thread_id: z.string().min(1).optional(),
  /** Message kind; absent on older rows and means 'message'. */
  kind: z.enum(AGENT_MESSAGE_ITEM_KINDS).optional(),
  /** Id of the message this one answers (a delegation result names its delegation); null/absent if none. */
  in_reply_to: z.string().min(1).nullish(),
  text: z.string(),
  created_at: Zod3DatetimeOffset,
});
/** Inferred type of {@link AgentMessageItem}. */
export type AgentMessageItem = z.infer<typeof AgentMessageItem>;

/** Frame the stream sends for an agent message: `{ type: 'event', event: <AgentMessageItem> }`. */
export const AgentMessageStreamFrame = z.object({
  type: z.literal('event'),
  event: AgentMessageItem,
});
/** Inferred type of {@link AgentMessageStreamFrame}. */
export type AgentMessageStreamFrame = z.infer<typeof AgentMessageStreamFrame>;
