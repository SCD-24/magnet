import type { PostMessageInput } from '../messageInput';
import type { Turn } from './chatTypes';
import type { ChatDeps } from './useChat';

/**
 * Body of the post of one user message. A room's message names an agent only on a targeted retry.
 * @param deps - the conversation (agent, room).
 * @param threadId - thread to post to.
 * @param user - the message's text and attachments.
 * @param targetAgentId - room only: the one agent to wake.
 * @returns the body; `attachments` is absent when there are none.
 */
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

/**
 * The optimistic turn of a message sent here.
 * @param id - the turn id.
 * @param text - the message text; empty for an attachment-only message.
 * @param attachments - the files sent with it, if any.
 * @returns the turn; `attachments` is absent when there are none.
 */
export function sentTurn(id: string, text: string, attachments?: Turn['attachments']): Turn {
  const turn: Turn = { id, role: 'user', text, at: new Date().toISOString() };
  return attachments?.length ? { ...turn, attachments } : turn;
}
