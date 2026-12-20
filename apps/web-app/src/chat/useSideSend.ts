import { useCallback } from 'react';
import { isUnauthorized } from '../api';
import type { PostMessageInput } from '../messageInput';
import { isThreadArchived } from './sendFailure';
import type { ChatDeps } from './useChat';

export type SendSide = (text: string, targetAgentId?: string) => Promise<void>;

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
