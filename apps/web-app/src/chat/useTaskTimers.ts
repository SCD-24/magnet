import { useEffect, useRef, type Dispatch } from 'react';
import type { Approvals } from './approvals';
import type { AliveStatus } from '@magnet/runtime-contracts';
import type { ChatAction, ChatState } from './chatState';

export const STILL_WORKING_AFTER_MS = 15_000;

export const STALLED_AFTER_MS = 60_000;

export function waitingTaskIds(approvals: Approvals): ReadonlySet<string> {
  const { approvals: list, ui } = approvals.state;
  const open = list.filter((approval) => (ui[approval.id]?.phase ?? 'idle') !== 'resolved');
  return new Set(open.map((approval) => approval.taskId));
}

export function retryBackoffMs(status?: AliveStatus): number {
  return status?.kind === 'retrying' ? (status.delayMs ?? 0) : 0;
}

export function phaseDelayMs(phase: string, status?: AliveStatus): number {
  if (phase === 'thinking') return STILL_WORKING_AFTER_MS;
  return STALLED_AFTER_MS - STILL_WORKING_AFTER_MS + retryBackoffMs(status);
}

interface TaskTimer {
  key: string;
  timer: ReturnType<typeof setTimeout>;
}

type Timers = Map<string, TaskTimer>;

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
  const delay = phaseDelayMs(phase, state.taskStatus?.[taskId]);
  const next = phase === 'thinking' ? 'still' : 'stalled';
  const timer = setTimeout(() => dispatch({ type: 'taskPhase', taskId, phase: next }), delay);
  timers.set(taskId, { key, timer });
}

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
