import type { PostMessageInput } from '../messageInput';
import type { Turn } from './chatTypes';
import type { ChatDeps } from './useChat';

export function postBody(
  deps: Pick<ChatDeps, 'agent' | 'room'>,
  threadId: string,
  user: Pick<Turn, 'text' | 'attachments'>,
  targetAgentId?: string,
): PostMessageInput {
  const message = { threadId, text: user.text };
  const body = user.attachments ? { ...message, attachments: user.attachments } : message;
  if (deps.room === undefined) return { ...body, targetAgentId: deps.agent.id };
  return targetAgentId ? { ...body, targetAgentId } : body;
}

export function sentTurn(id: string, text: string, attachments?: Turn['attachments']): Turn {
  const turn: Turn = { id, role: 'user', text, at: new Date().toISOString() };
  return attachments?.length ? { ...turn, attachments } : turn;
}
