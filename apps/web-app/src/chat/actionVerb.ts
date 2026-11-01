import type { AgentMessageItem } from '@magnet/api-contract';

/**
 * What an agent-to-agent message does. Room messages are a 'delegation' (hop 0) or a 'handoff'
 * (a later @mention hop). Direct messages are a 'delegation', its 'delegation_result', a 'reply'
 * (a message answering another) or a plain 'message'.
 */
export type MessageKind = 'delegation' | 'handoff' | 'delegation_result' | 'reply' | 'message';

/**
 * Classifies a message for display. A room message (room_id set) keeps the hop logic: hop 0
 * originates the work, a later hop forwards it. A direct message follows its kind; an absent kind
 * is a plain message, shown as a reply when it names the message it answers.
 * @param item - the message's hop, kind, in_reply_to and room_id.
 * @returns the kind of the message.
 */
export function messageKind(
  item: Pick<AgentMessageItem, 'hop' | 'kind' | 'in_reply_to' | 'room_id'>,
): MessageKind {
  if (item.room_id) return item.hop > 0 ? 'handoff' : 'delegation';
  if (item.kind === 'delegation' || item.kind === 'delegation_result') return item.kind;
  return item.in_reply_to ? 'reply' : 'message';
}

const VERBS: Record<MessageKind, string> = {
  delegation: 'delegated to',
  handoff: 'handed off to',
  delegation_result: 'Result from',
  reply: 'replied to',
  message: 'messaged',
};

const FALLBACK_VERB = 'messaged';

/** Verb of a message that continues a chain (everything after its first message). */
export const REPLY_VERB = 'replied to';

/**
 * Phrase in a card header: joins sender and recipient ("@a delegated to @b"), or for a
 * delegation result leads the sender ("Result from @a").
 * @param kind - the message kind, if known.
 * @returns the verb phrase.
 */
export function actionVerb(kind: MessageKind | undefined): string {
  return kind ? VERBS[kind] : FALLBACK_VERB;
}
