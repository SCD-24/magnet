import { useCallback, useEffect, useReducer, useRef, useState, type Dispatch } from 'react';
import { ApiError, describeApiError, type Agent, type Api, type ThreadItem } from '../api';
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
  /** An agent message opened from a card: reopens its thread and loads the history. */
  reopen?: ReopenTarget;
  /**
   * Room to chat in: its id is the thread id, history is loaded, and messages carry no target
   * agent (the Platform routes them by mention and lead).
   */
  room?: { id: string };
}

/** Thread to reopen and the message to scroll to in it. */
export interface ReopenTarget {
  threadId: string;
  messageId: string;
}

/** What useChat returns. */
export interface Chat {
  state: ChatState;
  posting: boolean;
  send: (text: string) => void;
  approvals: Approvals;
  /** Status of loading a reopened thread's history ('idle' for a fresh thread). */
  history: HistoryStatus;
  /** Reloads the history after an error; no-op for a fresh thread. */
  retryHistory: () => void;
}

/** Loading state of a reopened thread's history. */
export type HistoryStatus = 'idle' | 'loading' | 'error';

interface StreamArgs {
  stream: StreamFactory;
  api: Api;
  threadId: string;
  dispatch: Dispatch<ChatAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  /** True when reopening an existing thread whose history must be loaded. */
  resumed: boolean;
  setHistory: Dispatch<HistoryStatus>;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

/** Re-fetch the whole thread from its start; the reducer dedupes by event id. */
async function pageThrough(
  api: Api,
  threadId: string,
  feed: (event: ThreadItem) => void,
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

interface LoaderArgs {
  api: Api;
  threadId: string;
  feed: (event: ThreadItem) => void;
  isActive: () => boolean;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  setHistory: Dispatch<HistoryStatus>;
}

/** Loads the whole history and reports its status; only the latest load may report. */
function makeHistoryLoader(a: LoaderArgs): () => void {
  let latest = 0;
  return () => {
    latest += 1;
    const mine = latest;
    a.refreshApprovals();
    pageThrough(a.api, a.threadId, a.feed, a.isActive)
      .then((): HistoryStatus | null => 'idle')
      .catch((error: unknown): HistoryStatus | null => {
        if (!isUnauthorized(error)) return 'error';
        if (a.isActive()) a.onUnauthorized();
        return null;
      })
      .then((status) => {
        if (status && a.isActive() && mine === latest) a.setHistory(status);
      });
  };
}

function makeCatchUp(a: LoaderArgs): () => void {
  const guard = (error: unknown): void => {
    // A stale catch-up (thread switched or effect torn down) must not sign the user out.
    if (a.isActive() && isUnauthorized(error)) a.onUnauthorized();
  };
  return singleFlight(() => {
    a.refreshApprovals();
    return pageThrough(a.api, a.threadId, a.feed, a.isActive).catch(guard);
  }, a.isActive);
}

function makeFeed(args: StreamArgs): (event: ThreadItem) => void {
  const { dispatch, threadId, refreshApprovals } = args;
  return (event) => {
    if (event.type.startsWith(APPROVAL_EVENT_PREFIX)) refreshApprovals();
    dispatch({ type: 'event', event, threadId });
  };
}

function useStreamEvents(args: StreamArgs): () => void {
  const { stream, api, threadId, dispatch, onUnauthorized, refreshApprovals } = args;
  const { resumed, setHistory } = args;
  const retryRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    let active = true;
    const isActive = (): boolean => active;
    const feed = makeFeed(args);
    const loader = { api, threadId, feed, isActive, onUnauthorized, refreshApprovals, setHistory };
    const catchUp = makeCatchUp(loader);
    const load = makeHistoryLoader(loader);
    retryRef.current = () => {
      if (!resumed) return;
      setHistory('loading');
      load();
    };
    if (resumed) load();
    const close = stream({ onEvent: feed, onAuthError: onUnauthorized, onReconnect: catchUp });
    return () => {
      active = false;
      close();
    };
  }, [stream, api, threadId, dispatch, onUnauthorized, refreshApprovals, resumed, setHistory]);
  return useCallback(() => retryRef.current(), []);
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
  const { agent, api, newId, onUnauthorized, room } = deps;
  return useCallback(
    (text: string) => {
      const quiet = room !== undefined;
      dispatch({ type: 'sent', turn: { id: `user-${newId()}`, role: 'user', text }, quiet });
      setPosting(true);
      api
        .postMessage(quiet ? { threadId, text } : { threadId, text, targetAgentId: agent.id })
        .catch((error: unknown) =>
          isUnauthorized(error)
            ? onUnauthorized()
            : dispatch({ type: 'sendFailed', message: describeApiError(error) }),
        )
        .finally(() => setPosting(false));
    },
    [api, agent.id, room, newId, threadId, onUnauthorized, dispatch, setPosting],
  );
}

/**
 * Drives one conversation (one fresh thread, or the thread reopened after step-up) with one agent.
 * @param deps - agent, backend, stream, id generator and unauthorized handler.
 * @returns state plus a send function.
 */
export function useChat(deps: ChatDeps): Chat {
  const { api, stream, newId, stepUp, onUnauthorized, resume, focus, reopen } = deps;
  const reopened = resume ?? focus ?? reopen;
  const [threadId] = useState(() => deps.room?.id ?? reopened?.threadId ?? newId());
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [posting, setPosting] = useState(false);
  const approvals = useApprovals({ api, threadId, stepUp, onUnauthorized });
  const refreshApprovals = approvals.refresh;
  const resumed = reopened !== undefined || deps.room !== undefined;
  const [history, setHistory] = useState<HistoryStatus>(resumed ? 'loading' : 'idle');
  const retryHistory = useStreamEvents({
    stream,
    api,
    threadId,
    dispatch,
    onUnauthorized,
    refreshApprovals,
    resumed,
    setHistory,
  });
  useMarkVerified(resume, approvals);
  const send = useSend({ deps, threadId, dispatch, setPosting });
  return { state, posting, send, approvals, history, retryHistory };
}
