import { useCallback, useEffect, useRef, type Dispatch } from 'react';
import { isUnauthorized, type Api } from '../api';
import type { ChatAction, ChatState, Turn } from './chatTypes';
import { STOP_TIMEOUT_MS, runningTaskId, stopErrorText } from './stopState';

interface StopArgs {
  api: Api;
  dispatch: Dispatch<ChatAction>;
  onUnauthorized: () => void;
}

export interface UseStopArgs extends StopArgs {
  state: ChatState;
  send: (text: string, attachments?: Turn['attachments']) => void;
  setPosting: (posting: boolean) => void;
}

export type PickTasks = (state: ChatState) => string[];

export interface StopActions {
  cancel: () => void;
  cancelTask: (taskId: string) => void;
  sendNow: (text: string, attachments?: Turn['attachments'], pick?: PickTasks) => Promise<boolean>;
}

function requestStop(a: StopArgs, taskIds: string[]): Promise<boolean> {
  a.dispatch({ type: 'stopping', taskIds });
  const call = a.api.cancelTasks?.(taskIds) ?? Promise.reject(new Error('cancel unavailable'));
  return call
    .then(() => true)
    .catch((error: unknown) => {
      if (isUnauthorized(error)) a.onUnauthorized();
      else a.dispatch({ type: 'stopFailed', taskIds, message: stopErrorText(error) });
      return false;
    });
}

function useStopTimers(stopping: ChatState['stopping'], dispatch: Dispatch<ChatAction>): void {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = timers.current;
    const waiting = Object.keys(stopping ?? {}).filter((id) => stopping?.[id] === 'stopping');
    for (const [id, timer] of live) {
      if (waiting.includes(id)) continue;
      clearTimeout(timer);
      live.delete(id);
    }
    const fire = (taskId: string) => () => {
      live.delete(taskId);
      dispatch({ type: 'stillStopping', taskId });
    };
    waiting
      .filter((id) => !live.has(id))
      .forEach((id) => live.set(id, setTimeout(fire(id), STOP_TIMEOUT_MS)));
  }, [stopping, dispatch]);
  useEffect(() => {
    const live = timers.current;
    return () => live.forEach((timer) => clearTimeout(timer));
  }, []);
}

function useSendNow(args: UseStopArgs, latest: { current: ChatState }): StopActions['sendNow'] {
  const { api, dispatch, onUnauthorized, send, setPosting } = args;
  return useCallback(
    (text: string, attachments?: Turn['attachments'], pick?: PickTasks) => {
      const ids = pick ? pick(latest.current) : latest.current.pending;
      if (ids.length === 0) {
        send(text, attachments);
        return Promise.resolve(true);
      }
      setPosting(true);
      return requestStop({ api, dispatch, onUnauthorized }, ids).then((ok) => {
        setPosting(false);
        if (ok) send(text, attachments);
        return ok;
      });
    },
    [api, dispatch, onUnauthorized, send, setPosting, latest],
  );
}

export function useStop(args: UseStopArgs): StopActions {
  const { api, dispatch, onUnauthorized, state } = args;
  const latest = useRef(state);
  useEffect(() => {
    latest.current = state;
  });
  useStopTimers(state.stopping, dispatch);
  const sendNow = useSendNow(args, latest);
  const cancel = useCallback(() => {
    const id = runningTaskId(latest.current);
    if (id !== undefined) void requestStop({ api, dispatch, onUnauthorized }, [id]);
  }, [api, dispatch, onUnauthorized]);
  const cancelTask = useCallback(
    (taskId: string) => void requestStop({ api, dispatch, onUnauthorized }, [taskId]),
    [api, dispatch, onUnauthorized],
  );
  return { cancel, cancelTask, sendNow };
}
