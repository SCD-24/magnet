import { useCallback, useEffect, useRef, useState, type Dispatch } from 'react';
import type { AliveStatus } from '@magnet/runtime-contracts';
import type { Api, ThreadItem } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import { APPROVAL_EVENT_PREFIX } from './approvals';
import {
  NO_PREVIOUS,
  historySession,
  type HistorySession,
  type HistoryStatus,
  type PreviousView,
} from './historySession';
import type { ThreadAction } from './threadReducer';
import type { StreamMode } from './useThreadChoice';

export type { HistoryStatus } from './historySession';

/** The older history of a thread: whether some is left, its load status, and the load. */
export interface PreviousPages extends PreviousView {
  /** Loads the next older page (also its Retry); ignored while one loads or none is left. */
  load: () => void;
}

/** The older pages as useChat holds them: also the load up to a user message. */
export interface HistoryPages extends PreviousPages {
  /** Loads older pages until one holds a user message; false when a load failed. */
  loadToMessage: () => Promise<boolean>;
}

/** What useThreadHistory needs. */
export interface ThreadHistoryArgs {
  stream: StreamFactory;
  api: Api;
  threadId: string;
  dispatch: Dispatch<ThreadAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  /** Whether to wait for the thread lookup, start a new thread or load an existing one. */
  mode: StreamMode;
  setHistory: Dispatch<HistoryStatus>;
  /** Message a deep link opens at: older pages load until it is shown. */
  target?: string;
}

function makeFeed(args: ThreadHistoryArgs): (event: ThreadItem) => void {
  const { dispatch, threadId, refreshApprovals } = args;
  return (event) => {
    if (event.type.startsWith(APPROVAL_EVENT_PREFIX)) refreshApprovals();
    dispatch({ type: 'event', event, threadId });
  };
}

function streamHandlers(
  args: ThreadHistoryArgs,
  feed: StreamHandlers['onEvent'],
  catchUp: () => void,
): StreamHandlers {
  const onAlive = (taskId: string, queued?: boolean, status?: AliveStatus): void =>
    args.dispatch({
      type: 'alive',
      taskId,
      ...(queued === true ? { queued } : {}),
      ...(status ? { status } : {}),
    });
  const onSubAgents = (taskId: string): void => args.dispatch({ type: 'subAgents', taskId });
  const live = { onAlive, onSubAgents };
  return { onEvent: feed, onAuthError: args.onUnauthorized, onReconnect: catchUp, ...live };
}

const IDLE: HistorySession = {
  open: () => undefined,
  catchUp: () => undefined,
  loadPrevious: () => undefined,
  loadToMessage: () => Promise.resolve(false),
};

/** Starts the stream and a history session per thread; the session is dropped on teardown. */
function useStreamEvents(
  args: ThreadHistoryArgs,
  session: { current: HistorySession },
  setPrevious: Dispatch<PreviousView>,
): void {
  const { stream, api, threadId, dispatch, onUnauthorized, refreshApprovals } = args;
  const { mode, setHistory, target } = args;
  useEffect(() => {
    if (mode === 'wait') return undefined;
    const resumed = mode === 'resumed';
    let active = true;
    const isActive = (): boolean => active;
    const loads = { api, threadId, dispatch, onUnauthorized, refreshApprovals, setHistory };
    const current = historySession({ ...loads, isActive, setPrevious, target }, resumed);
    session.current = current;
    setHistory(resumed ? 'loading' : 'idle');
    setPrevious(NO_PREVIOUS);
    if (resumed) current.open();
    const close = stream(streamHandlers(args, makeFeed(args), current.catchUp));
    return () => {
      active = false;
      close();
    };
  }, [stream, api, threadId, dispatch, onUnauthorized, refreshApprovals, mode, setHistory, target]);
}

/**
 * Streams a thread and loads its history: the latest window on open, the missed items on every
 * reconnect, and older pages on demand (or until a deep link's message is shown).
 * @param args - stream, backend, thread, dispatch, status setter and deep-link target.
 * @returns the window's Retry (a no-op for a new thread) and the older pages, with the load of
 *   older pages up to a user message (a failure card's Retry).
 */
export function useThreadHistory(args: ThreadHistoryArgs): {
  retryHistory: () => void;
  previous: HistoryPages;
} {
  const { mode, setHistory } = args;
  const session = useRef<HistorySession>(IDLE);
  const [previous, setPrevious] = useState<PreviousView>(NO_PREVIOUS);
  useStreamEvents(args, session, setPrevious);
  const retryHistory = useCallback(() => {
    if (mode !== 'resumed') return;
    setHistory('loading');
    session.current.open();
  }, [mode, setHistory]);
  const load = useCallback(() => session.current.loadPrevious(), []);
  const loadToMessage = useCallback(() => session.current.loadToMessage(), []);
  return { retryHistory, previous: { ...previous, load, loadToMessage } };
}
