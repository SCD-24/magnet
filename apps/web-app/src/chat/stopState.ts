import { ApiError, describeApiError } from '../api';
import type { ChatState, Turn } from './chatTypes';

export type StopPhase = 'stopping' | 'still';

export const STOP_TIMEOUT_MS = 10_000;

export const STOPPING_TEXT = 'Stopping…';

export const STILL_STOPPING_TEXT = 'Still stopping…';

export const STOP_ERROR_REASON = 'stop';

export const STOP_FAILED_TEXT = 'Could not stop the agent. Try again.';

const STOP_ERROR_PREFIX = 'stop-error-';

export type StopAction =
  | { type: 'stopping'; taskIds: string[] }
  | { type: 'stillStopping'; taskId: string }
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

export function stopCleared(state: ChatState, taskId: string): Partial<ChatState> {
  if (state.stopping?.[taskId] === undefined) return {};
  return { stopping: without(state.stopping, [taskId]) };
}

export function pendingStop(state: ChatState): { stop?: StopPhase } {
  const id = state.pending.find((taskId) => state.stopping?.[taskId] !== undefined);
  const stop = id === undefined ? undefined : state.stopping?.[id];
  return stop ? { stop } : {};
}

export function runningTaskId(state: ChatState): string | undefined {
  return state.pending[0];
}

export function stoppable(state: ChatState): boolean {
  const id = runningTaskId(state);
  return id !== undefined && state.stopping?.[id] === undefined;
}

export function stopErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code !== 'unknown') return describeApiError(error);
  return STOP_FAILED_TEXT;
}
