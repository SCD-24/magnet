import { useCallback, useEffect, useReducer, useState, type Dispatch } from 'react';
import { ApiError, describeApiError, type Agent, type Api, type ApiEvent } from '../api';
import type { StreamFactory } from '../stream';
import { chatReducer, initialChatState, type ChatAction, type ChatState } from './chatState';

/** Dependencies of a conversation. */
export interface ChatDeps {
  agent: Agent;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  /** Called when the backend or stream reports the session is no longer valid. */
  onUnauthorized: () => void;
}

/** What useChat returns. */
export interface Chat {
  state: ChatState;
  posting: boolean;
  send: (text: string) => void;
}

interface StreamArgs {
  stream: StreamFactory;
  api: Api;
  threadId: string;
  dispatch: Dispatch<ChatAction>;
  onUnauthorized: () => void;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

/** Re-fetch the whole thread from its start; the reducer dedupes by event id. */
async function pageThrough(
  api: Api,
  threadId: string,
  feed: (event: ApiEvent) => void,
  isActive: () => boolean,
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await api.getThreadEvents(threadId, { after: cursor });
    if (!isActive()) return;
    page.events.forEach(feed);
    cursor = page.nextAfter ?? undefined;
  } while (cursor);
}

function singleFlight(run: () => Promise<void>, isActive: () => boolean): () => void {
  let running = false;
  let again = false;
  const loop = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      await run();
    } while (again && isActive());
    running = false;
  };
  return () => void loop();
}

function useStreamEvents({ stream, api, threadId, dispatch, onUnauthorized }: StreamArgs) {
  useEffect(() => {
    let active = true;
    const isActive = (): boolean => active;
    const feed = (event: ApiEvent): void => dispatch({ type: 'event', event, threadId });
    const guard = (error: unknown): void => {
      // A stale catch-up (thread switched or effect torn down) must not sign the user out.
      if (active && isUnauthorized(error)) onUnauthorized();
    };
    const catchUp = singleFlight(
      () => pageThrough(api, threadId, feed, isActive).catch(guard),
      isActive,
    );
    const close = stream({ onEvent: feed, onAuthError: onUnauthorized, onReconnect: catchUp });
    return () => {
      active = false;
      close();
    };
  }, [stream, api, threadId, dispatch, onUnauthorized]);
}

/**
 * Drives one conversation (one fresh thread) with one agent.
 * @param deps - agent, backend, stream, id generator and unauthorized handler.
 * @returns state plus a send function.
 */
export function useChat({ agent, api, stream, newId, onUnauthorized }: ChatDeps): Chat {
  const [threadId] = useState(newId);
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [posting, setPosting] = useState(false);
  useStreamEvents({ stream, api, threadId, dispatch, onUnauthorized });
  const send = useCallback(
    (text: string) => {
      dispatch({ type: 'sent', turn: { id: `user-${newId()}`, role: 'user', text } });
      setPosting(true);
      api
        .postMessage({ threadId, text, targetAgentId: agent.id })
        .catch((error: unknown) =>
          isUnauthorized(error)
            ? onUnauthorized()
            : dispatch({ type: 'sendFailed', message: describeApiError(error) }),
        )
        .finally(() => setPosting(false));
    },
    [api, agent.id, newId, threadId, onUnauthorized],
  );
  return { state, posting, send };
}
