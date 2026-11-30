import { useCallback } from 'react';
import { isUnauthorized } from '../api';
import type { PostMessageInput } from '../messageInput';
import { isThreadArchived } from './sendFailure';
import type { ChatDeps } from './useChat';

/** Posts a side question; `targetAgentId` names a room member. Rejects when the post failed. */
export type SendSide = (text: string, targetAgentId?: string) => Promise<void>;

/**
 * The body of a side question: a 1:1 chat's names its agent, a room's the member asked.
 * @param deps - the conversation (agent, room).
 * @param threadId - thread to post to.
 * @param text - the question.
 * @param targetAgentId - room only: the member to ask.
 * @returns the body, flagged `side`.
 */
export function sideBody(
  deps: Pick<ChatDeps, 'agent' | 'room'>,
  threadId: string,
  text: string,
  targetAgentId?: string,
): PostMessageInput {
  const target = deps.room === undefined ? deps.agent.id : targetAgentId;
  const body = { threadId, text, side: true };
  return target === undefined ? body : { ...body, targetAgentId: target };
}

/**
 * Posts side questions (`/btw`). No turn is added here: the question shows once the stream (or
 * history) echoes it, flagged `side`, so it never waits as the thread's pending turn.
 * @param deps - the conversation's backend, agent, room and unauthorized handler.
 * @param threadId - thread to post to.
 * @param onArchived - called when the post was refused because the thread is archived.
 * @returns the send; it rejects with the failure so the command can report it.
 */
export function useSideSend(deps: ChatDeps, threadId: string, onArchived: () => void): SendSide {
  const { api, agent, room, onUnauthorized } = deps;
  return useCallback(
    async (text, targetAgentId) => {
      try {
        await api.postMessage(sideBody({ agent, room }, threadId, text, targetAgentId));
      } catch (error) {
        if (isUnauthorized(error)) onUnauthorized();
        if (isThreadArchived(error)) onArchived();
        throw error;
      }
    },
    [api, agent, room, threadId, onUnauthorized, onArchived],
  );
}
