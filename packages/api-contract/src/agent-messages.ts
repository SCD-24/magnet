import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

const AGENT_MESSAGE_ITEM_TYPE = 'agent_message';

const AGENT_MESSAGE_ITEM_KINDS = ['message', 'delegation', 'delegation_result'] as const;

export const AgentMessageItem = z.object({
  type: z.literal(AGENT_MESSAGE_ITEM_TYPE),
  id: z.string().min(1),
  thread_id: z.string().min(1),
  sender_agent_id: z.string().min(1),
  recipient_agent_id: z.string().min(1),
  correlation_id: z.string().min(1),
  hop: z.number().int().min(0),
  room_id: z.string().min(1).optional(),
  sender_thread_id: z.string().min(1).optional(),
  kind: z.enum(AGENT_MESSAGE_ITEM_KINDS).optional(),
  in_reply_to: z.string().min(1).nullish(),
  text: z.string(),
  created_at: Zod3DatetimeOffset,
});
export type AgentMessageItem = z.infer<typeof AgentMessageItem>;

export const AgentMessageStreamFrame = z.object({
  type: z.literal('event'),
  event: AgentMessageItem,
});
export type AgentMessageStreamFrame = z.infer<typeof AgentMessageStreamFrame>;
