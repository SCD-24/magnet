import { useEffect, useRef, type Dispatch } from 'react';
import type { Approvals } from './approvals';
import type { ChatAction, ChatState } from './chatState';

/** A pending turn with no news for this long shows 'Still working…'. */
export const STILL_WORKING_AFTER_MS = 15_000;

/** A pending turn with no news for this long is stalled. */
export const STALLED_AFTER_MS = 60_000;

/** Task ids with an open approval: those agents wait on the user, not on their model. */
export function waitingTaskIds(approvals: Approvals): ReadonlySet<string> {
  const { approvals: list, ui } = approvals.state;
  const open = list.filter((approval) => (ui[approval.id]?.phase ?? 'idle') !== 'resolved');
  return new Set(open.map((approval) => approval.taskId));
}

interface TaskTimer {
  key: string;
  timer: ReturnType<typeof setTimeout>;
}

type Timers = Map<string, TaskTimer>;

/** Starts, keeps or stops one task's timer so that it matches the task's phase and activity. */
function arm(
  timers: Timers,
  state: ChatState,
  taskId: string,
  paused: boolean,
  dispatch: Dispatch<ChatAction>,
): void {
  const phase = state.taskPhase[taskId] ?? 'thinking';
  const stopped = paused || phase === 'stalled';
  const key = `${phase}:${String(state.taskActivity[taskId] ?? 0)}:${String(stopped)}`;
  const current = timers.get(taskId);
  if (current?.key === key) return;
  if (current) clearTimeout(current.timer);
  timers.delete(taskId);
  if (stopped) return;
  const thinking = phase === 'thinking';
  const delay = thinking ? STILL_WORKING_AFTER_MS : STALLED_AFTER_MS - STILL_WORKING_AFTER_MS;
  const next = thinking ? 'still' : 'stalled';
  const timer = setTimeout(() => dispatch({ type: 'taskPhase', taskId, phase: next }), delay);
  timers.set(taskId, { key, timer });
}

/**
 * A room's per-agent clocks: each pending task goes thinking, still working, stalled on its own.
 * A task's timer restarts only on that task's events, so a slow agent never inherits a sibling's
 * clock and a finished agent's timer stops with its task.
 * @param state - the conversation.
 * @param waiting - tasks with an open approval; their clocks are paused.
 * @param enabled - true for a room; a 1:1 chat keeps its single clock.
 * @param dispatch - the reducer's dispatch.
 */
export function useTaskTimers(
  state: ChatState,
  waiting: ReadonlySet<string>,
  enabled: boolean,
  dispatch: Dispatch<ChatAction>,
): void {
  const timers = useRef<Timers>(new Map());
  useEffect(() => {
    if (!enabled) return;
    const live = new Set(state.pending);
    timers.current.forEach((entry, taskId) => {
      if (live.has(taskId)) return;
      clearTimeout(entry.timer);
      timers.current.delete(taskId);
    });
    state.pending.forEach((id) => arm(timers.current, state, id, waiting.has(id), dispatch));
  });
  useEffect(() => {
    const held = timers.current;
    return () => {
      held.forEach((entry) => clearTimeout(entry.timer));
      held.clear();
    };
  }, []);
}
