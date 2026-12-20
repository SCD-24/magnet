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

export interface PreviousPages extends PreviousView {
  load: () => void;
}

export interface HistoryPages extends PreviousPages {
  loadToMessage: () => Promise<boolean>;
}

export interface ThreadHistoryArgs {
  stream: StreamFactory;
  api: Api;
  threadId: string;
  dispatch: Dispatch<ThreadAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  mode: StreamMode;
  setHistory: Dispatch<HistoryStatus>;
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
