import type { AgentMessageItem } from '@magnet/api-contract';

export type MessageKind = 'delegation' | 'handoff' | 'delegation_result' | 'reply' | 'message';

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

export const REPLY_VERB = 'replied to';

export function actionVerb(kind: MessageKind | undefined): string {
  return kind ? VERBS[kind] : FALLBACK_VERB;
}
