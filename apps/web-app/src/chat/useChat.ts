import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch } from 'react';
import { ApiError, describeApiError, type Agent, type Api, type ApiEvent } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { APPROVAL_EVENT_PREFIX, useApprovals, type Approvals } from './approvals';
import { chatReducer, initialChatState, type ChatAction, type ChatState } from './chatState';

/** Dependencies of a conversation. */
export interface ChatDeps {
  agent: Agent;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  /** Starts the step-up re-authentication for an approval. */
  stepUp: (state: StepUpState) => Promise<void>;
  /** Called when the backend or stream reports the session is no longer valid. */
  onUnauthorized: () => void;
  /** Step-up state returned by the redirect: reopens that thread and marks the card verified. */
  resume?: StepUpState;
  /** Deep-linked approval: reopens its thread without marking it verified. */
  focus?: StepUpState;
}

/** What useChat returns. */
export interface Chat {
  state: ChatState;
  posting: boolean;
  send: (text: string) => void;
  approvals: Approvals;
}

interface StreamArgs {
  stream: StreamFactory;
  api: Api;
  threadId: string;
  dispatch: Dispatch<ChatAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  /** True when reopening an existing thread whose history must be loaded. */
  resumed: boolean;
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

function useStreamEvents(args: StreamArgs) {
  const { stream, api, threadId, dispatch, onUnauthorized, refreshApprovals, resumed } = args;
  useEffect(() => {
    let active = true;
    const isActive = (): boolean => active;
    const feed = (event: ApiEvent): void => {
      if (event.type.startsWith(APPROVAL_EVENT_PREFIX)) refreshApprovals();
      dispatch({ type: 'event', event, threadId });
    };
    const guard = (error: unknown): void => {
      // A stale catch-up (thread switched or effect torn down) must not sign the user out.
      if (active && isUnauthorized(error)) onUnauthorized();
    };
    const catchUp = singleFlight(() => {
      refreshApprovals();
      return pageThrough(api, threadId, feed, isActive).catch(guard);
    }, isActive);
    if (resumed) catchUp();
    const close = stream({ onEvent: feed, onAuthError: onUnauthorized, onReconnect: catchUp });
    return () => {
      active = false;
      close();
    };
  }, [stream, api, threadId, dispatch, onUnauthorized, refreshApprovals, resumed]);
}

function useMarkVerified(resume: StepUpState | undefined, approvals: Approvals): void {
  const done = useRef(false);
  const { markVerified, state } = approvals;
  useEffect(() => {
    if (!resume || done.current) return;
    if (!state.approvals.some((approval) => approval.id === resume.approvalId)) return;
    done.current = true;
    markVerified(resume.approvalId);
  }, [resume, state.approvals, markVerified]);
}

interface SendArgs {
  deps: ChatDeps;
  threadId: string;
  dispatch: Dispatch<ChatAction>;
  setPosting: (posting: boolean) => void;
}

function useSend({ deps, threadId, dispatch, setPosting }: SendArgs): Chat['send'] {
  const { agent, api, newId, onUnauthorized } = deps;
  return useCallback(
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
    [api, agent.id, newId, threadId, onUnauthorized, dispatch, setPosting],
  );
}

/**
 * Drives one conversation (one fresh thread, or the thread reopened after step-up) with one agent.
 * @param deps - agent, backend, stream, id generator and unauthorized handler.
 * @returns state plus a send function.
 */
export function useChat(deps: ChatDeps): Chat {
  const { api, stream, newId, stepUp, onUnauthorized, resume, focus } = deps;
  const reopened = resume ?? focus;
  const [threadId] = useState(() => reopened?.threadId ?? newId());
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [posting, setPosting] = useState(false);
  const approvals = useApprovals({ api, threadId, stepUp, onUnauthorized });
  const refreshApprovals = approvals.refresh;
  const resumed = reopened !== undefined;
  useStreamEvents({ stream, api, threadId, dispatch, onUnauthorized, refreshApprovals, resumed });
  useMarkVerified(resume, approvals);
  const send = useSend({ deps, threadId, dispatch, setPosting });
  return { state, posting, send, approvals };
}
