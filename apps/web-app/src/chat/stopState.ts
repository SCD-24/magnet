import { ApiError, describeApiError } from '../api';
import type { ChatState, Turn } from './chatTypes';

/** How a requested stop stands: waiting for its task.cancelled, then still waiting after a while. */
export type StopPhase = 'stopping' | 'still';

/** How long a stop waits for its task.cancelled before the row says 'Still stopping…'. */
export const STOP_TIMEOUT_MS = 10_000;

/** Row text while a stop waits for the server. */
export const STOPPING_TEXT = 'Stopping…';

/** Row text once a stop has waited longer than STOP_TIMEOUT_MS. */
export const STILL_STOPPING_TEXT = 'Still stopping…';

/** Reason of the 'error' turn a failed stop adds; it offers no Retry of the message. */
export const STOP_ERROR_REASON = 'stop';

/** Shown when a stop failed for a reason the API errors do not name. */
export const STOP_FAILED_TEXT = 'Could not stop the agent. Try again.';

const STOP_ERROR_PREFIX = 'stop-error-';

/** The actions of a stop the user asked for; the server ends the task with task.cancelled. */
export type StopAction =
  /** The cancel request for these tasks was sent: their rows show 'Stopping…'. */
  | { type: 'stopping'; taskIds: string[] }
  /** The stop of this task has waited STOP_TIMEOUT_MS without its task.cancelled. */
  | { type: 'stillStopping'; taskId: string }
  /** The cancel request failed: the tasks stay pending and the error shows. */
  | { type: 'stopFailed'; taskIds: string[]; message: string };

function without(stopping: Record<string, StopPhase>, ids: string[]): Record<string, StopPhase> {
  return Object.fromEntries(Object.entries(stopping).filter(([id]) => !ids.includes(id)));
}

function markStopping(state: ChatState, taskIds: string[]): ChatState {
  const ids = taskIds.filter((id) => state.pending.includes(id));
  if (ids.length === 0) return state;
  const marks = Object.fromEntries(ids.map((id) => [id, 'stopping' as const]));
  return { ...state, stopping: { ...state.stopping, ...marks } };
}

function markStill(state: ChatState, taskId: string): ChatState {
  if (state.stopping?.[taskId] !== 'stopping') return state;
  return { ...state, stopping: { ...state.stopping, [taskId]: 'still' } };
}

function failStop(state: ChatState, taskIds: string[], message: string): ChatState {
  const id = `${STOP_ERROR_PREFIX}${String(state.turns.length)}`;
  const turn: Turn = { id, role: 'error', text: `Error: ${message}`, reason: STOP_ERROR_REASON };
  return {
    ...state,
    stopping: without(state.stopping ?? {}, taskIds),
    turns: [...state.turns, turn],
  };
}

/**
 * Applies a stop action. Only pending tasks can be stopping; nothing here closes a task, so the
 * UI says 'Stopped.' only once the server's task.cancelled arrives.
 * @param state - current state.
 * @param action - the stop action.
 * @returns the next state.
 */
export function applyStop(state: ChatState, action: StopAction): ChatState {
  switch (action.type) {
    case 'stopping':
      return markStopping(state, action.taskIds);
    case 'stillStopping':
      return markStill(state, action.taskId);
    case 'stopFailed':
      return failStop(state, action.taskIds, action.message);
  }
}

/**
 * Forgets the stop of a task that ended (cancelled, replied, failed or completed).
 * @param state - current state.
 * @param taskId - the task that ended.
 * @returns the state fields to merge.
 */
export function stopCleared(state: ChatState, taskId: string): Partial<ChatState> {
  if (state.stopping?.[taskId] === undefined) return {};
  return { stopping: without(state.stopping, [taskId]) };
}

/**
 * The stop phase the 1:1 pending row shows: that of the first pending task being stopped.
 * @param state - current state.
 * @returns `{ stop }` while a pending task is stopping, else nothing.
 */
export function pendingStop(state: ChatState): { stop?: StopPhase } {
  const id = state.pending.find((taskId) => state.stopping?.[taskId] !== undefined);
  const stop = id === undefined ? undefined : state.stopping?.[id];
  return stop ? { stop } : {};
}

/**
 * The running task of a 1:1 thread: the oldest pending one (later messages queue behind it).
 * @param state - current state.
 * @returns its id, or undefined while no task id is known yet.
 */
export function runningTaskId(state: ChatState): string | undefined {
  return state.pending[0];
}

/**
 * True when the 1:1 Stop can be offered: the running task's id is known and it is not stopping.
 * A message whose task.created has not arrived yet has no id to cancel, so Stop waits for it.
 * @param state - current state.
 */
export function stoppable(state: ChatState): boolean {
  const id = runningTaskId(state);
  return id !== undefined && state.stopping?.[id] === undefined;
}

/**
 * User-facing text of a failed stop: the API error's sentence, or STOP_FAILED_TEXT when the
 * error has no specific one (its generic text speaks of sending a message).
 * @param error - the thrown value.
 */
export function stopErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code !== 'unknown') return describeApiError(error);
  return STOP_FAILED_TEXT;
}
