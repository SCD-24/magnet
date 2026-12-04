import { useCallback, useEffect, useRef, type Dispatch } from 'react';
import { isUnauthorized, type Api } from '../api';
import type { ChatAction, ChatState, Turn } from './chatTypes';
import { STOP_TIMEOUT_MS, runningTaskId, stopErrorText } from './stopState';

/** What a stop needs: the backend, the reducer and the session-expired handler. */
interface StopArgs {
  api: Api;
  dispatch: Dispatch<ChatAction>;
  onUnauthorized: () => void;
}

/** What useStop needs besides StopArgs. */
export interface UseStopArgs extends StopArgs {
  state: ChatState;
  send: (text: string, attachments?: Turn['attachments']) => void;
  setPosting: (posting: boolean) => void;
}

/** Selects, from the state at send time, the tasks Send now stops. */
export type PickTasks = (state: ChatState) => string[];

/** The stop controls of a conversation. */
export interface StopActions {
  /** Stops the running task of a 1:1 thread; the queued ones then run in order. */
  cancel: () => void;
  /** Stops one task (a room's agent); the others keep going. */
  cancelTask: (taskId: string) => void;
  /**
   * Stops every pending task (or those `pick` selects), then sends; resolves false (nothing sent)
   * when the stop failed.
   */
  sendNow: (text: string, attachments?: Turn['attachments'], pick?: PickTasks) => Promise<boolean>;
}

/**
 * Asks the server to cancel the tasks and shows them stopping; a failed request takes the
 * 'Stopping…' back and shows the error. The tasks close only on their task.cancelled.
 */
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

/** After STOP_TIMEOUT_MS without task.cancelled, each stopping task says 'Still stopping…'. */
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

/**
 * Send now: stops every pending task (running and queued), or only the picked ones, then sends
 * unless the stop failed.
 */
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

/**
 * Stop, per-task Stop and Send now, all through the server's cancel API: nothing says 'Stopped.'
 * until the task.cancelled of a task arrives.
 * @param args - backend, reducer, current state, send and the posting flag.
 * @returns the stop controls.
 */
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
