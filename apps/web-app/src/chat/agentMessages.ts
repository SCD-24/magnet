import type { AgentMessageItem } from '@magnet/api-contract';
import { messageKind } from './actionVerb';
import type { ChatState, Turn } from './chatTypes';
import { belongsToThread } from './messageThread';

/** Inserts an agent message before the first later one, so messages sort by id (a ULID). */
function insertByMessageId(turns: Turn[], turn: Turn): Turn[] {
  const later = turns.findIndex((other) => other.role === 'agent-message' && other.id > turn.id);
  if (later === -1) return [...turns, turn];
  return [...turns.slice(0, later), turn, ...turns.slice(later)];
}

/** Adds an agent-to-agent message of this thread to the turns, once per message id. */
export function applyAgentMessage(
  state: ChatState,
  item: AgentMessageItem,
  threadId: string,
): ChatState {
  if (!belongsToThread(item, threadId) || state.seen.includes(item.id)) return state;
  const turn: Turn = {
    id: item.id,
    role: 'agent-message',
    text: item.text,
    senderAgentId: item.sender_agent_id,
    recipientAgentId: item.recipient_agent_id,
    hop: item.hop,
    correlationId: item.correlation_id,
    threadId: item.thread_id,
    senderThreadId: item.sender_thread_id,
    kind: messageKind(item),
    ...(item.in_reply_to ? { inReplyTo: item.in_reply_to } : {}),
    at: item.created_at,
  };
  return { ...state, seen: [...state.seen, item.id], turns: insertByMessageId(state.turns, turn) };
}
