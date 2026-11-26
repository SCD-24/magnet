import { renderHook } from '@testing-library/react';
import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, pendingView, type ChatState } from './chatState';
import { pausedTasks } from './controlPause';
import { pausedText } from './failureCopy';
import { STALLED_AFTER_MS, useTaskTimers } from './useTaskTimers';

const THREAD = 'th';
const TASK = 'T1';
const AGENT = 'A';
const HELD = 'not_run:control_held';
const TAKEN_AT = '2026-01-01T10:42:00.000Z';
const LATER = '2026-01-01T10:50:00.000Z';
const EARLIER = '2026-01-01T10:30:00.000Z';

function apply(state: ChatState, ...events: ThreadItem[]): ChatState {
  return events.reduce(
    (next, event) => chatReducer(next, { type: 'event', event, threadId: THREAD }),
    state,
  );
}

let seq = 0;
function event(type: string, payload: Record<string, unknown>, taskId = TASK): ThreadItem {
  seq += 1;
  return { id: `E${String(seq)}`, type, payload: { taskId, threadId: THREAD, ...payload } };
}

const created = (taskId = TASK) => event('task.created', { ownerAgentId: AGENT }, taskId);
const SHELL = { agentId: AGENT, toolRef: 'shell@1:run', action: 'run' };
const started = (requestId: string, taskId = TASK) =>
  event('tool.started', { ...SHELL, requestId }, taskId);
const heldOutcome = (requestId: string, taskId = TASK, at?: string): ThreadItem => ({
  ...event(
    'tool.outcome',
    { agentId: AGENT, toolRef: 'shell@1:run', requestId, status: 'blocked', errorClass: HELD },
    taskId,
  ),
  ...(at === undefined ? {} : { occurred_at: at }),
});

/** As the platform writes it: no task or thread id, the time on the event row. */
function control(
  to: string,
  at = TAKEN_AT,
  agentId = AGENT,
  reason?: string,
  from = 'user',
): ThreadItem {
  seq += 1;
  const payload = { agent_id: agentId, from, to, holder: to, version: seq, reason };
  return { id: `E${String(seq)}`, type: 'computer.control_changed', payload, occurred_at: at };
}

const running = apply(initialChatState, created(), started('R1'));
const paused = apply(running, control('user'), heldOutcome('R1'));

describe('pause while the user controls the desktop', () => {
  it('pauses on the takeover outcome and runs again once control is handed back', () => {
    expect(pendingView(paused, false)).toMatchObject({ phase: 'paused', pausedSince: TAKEN_AT });
    const back = apply(paused, control('agent', LATER));
    const view = pendingView(back, false);
    expect(view?.phase).toBe('thinking');
    expect(view?.pausedSince).toBeUndefined();
    expect(view?.tools).toBeUndefined();
    expect(pausedTasks(back).size).toBe(0);
  });

  it('does not restart the clock or count as activity', () => {
    expect(apply(running, control('user')).activity).toBe(running.activity);
  });

  it('ends quietly with Stopped when the task is cancelled', () => {
    const next = apply(paused, event('task.cancelled', {}));
    expect(pendingView(next, false)).toBeUndefined();
    expect(next.turns.at(-1)?.text).toBe('Stopped.');
    expect(next.toolProgress?.[TASK]).toBeUndefined();
  });

  it('ends as a failure on a real task.failed', () => {
    const next = apply(paused, event('task.failed', { code: 'provider' }));
    expect(pendingView(next, false)).toBeUndefined();
    expect(next.turns.at(-1)).toMatchObject({ role: 'failure', code: 'provider' });
  });

  it('ignores a control event of another agent', () => {
    expect(pendingView(apply(running, control('user', TAKEN_AT, 'B')), false)?.phase).toBe(
      'thinking',
    );
    expect(pendingView(apply(paused, control('agent', LATER, 'B')), false)?.phase).toBe('paused');
  });

  it('keeps the takeover time across viewer gone, viewer back and the idle warning', () => {
    const next = apply(
      paused,
      control('handoff_pending', LATER),
      control('user', LATER, AGENT, undefined, 'handoff_pending'),
      control('user', LATER, AGENT, 'idle_warning'),
    );
    expect(pendingView(next, false)?.pausedSince).toBe(TAKEN_AT);
  });

  it('starts a new hold on a take-over from the agent after a missed hand-back', () => {
    const next = apply(paused, control('user', LATER, AGENT, undefined, 'agent'));
    expect(pendingView(next, false)?.pausedSince).toBe(LATER);
  });

  it('stores a stable, readable take-over time for an unreadable occurred_at', () => {
    const next = apply(running, control('user', 'bogus'), heldOutcome('R1'));
    const since = pausedTasks(next).get(TASK) ?? '';
    expect(Number.isNaN(Date.parse(since))).toBe(false);
    expect(pausedTasks(apply(next, created('T2'))).get(TASK)).toBe(since);
  });

  it('drops a held outcome older than the last hand-back (catch-up after reconnect)', () => {
    const back = apply(paused, control('agent', LATER));
    const next = apply(back, heldOutcome('R2', TASK, TAKEN_AT));
    expect(next.toolProgress?.[TASK]?.some((tool) => tool.state === 'paused')).toBe(false);
    expect(pendingView(next, false)?.phase).toBe('thinking');
  });

  it('drops the paused line when the hand-back arrives before the tool outcome', () => {
    const back = apply(running, control('user'), control('agent', LATER));
    const next = apply(back, heldOutcome('R1', TASK, TAKEN_AT));
    expect(next.toolProgress?.[TASK]).toEqual([]);
    expect(pendingView(next, false)?.phase).toBe('thinking');
  });

  it('drops a stale held outcome of a task whose task.created came after the hand-back', () => {
    const back = apply(initialChatState, control('agent', LATER), created(), started('R1'));
    const next = apply(back, heldOutcome('R1', TASK, TAKEN_AT));
    expect(next.toolProgress?.[TASK]).toEqual([]);
  });

  it('keeps a held outcome newer than the last hand-back paused, for its take-over to come', () => {
    const back = apply(paused, control('agent', TAKEN_AT));
    const next = apply(back, heldOutcome('R2', TASK, LATER));
    expect(next.toolProgress?.[TASK]?.at(-1)?.state).toBe('paused');
    const stale = apply(next, heldOutcome('R3', TASK, EARLIER));
    expect(stale.toolProgress?.[TASK]?.map((tool) => tool.requestId)).toEqual(['R2']);
    const held = apply(next, control('user', LATER, AGENT, undefined, 'agent'));
    expect(pendingView(held, false)).toMatchObject({ phase: 'paused', pausedSince: LATER });
  });

  it('pauses with its sentence when the held outcome comes before the take-over', () => {
    const next = apply(running, heldOutcome('R1', TASK, TAKEN_AT), control('user'));
    const view = pendingView(next, false);
    expect(view).toMatchObject({ phase: 'paused', pausedSince: TAKEN_AT });
    expect(pausedText(view?.pausedSince ?? '')).toBe(pausedText(TAKEN_AT));
  });

  it('is not paused while the user holds without a takeover outcome', () => {
    expect(pendingView(apply(running, control('user')), false)?.phase).toBe('thinking');
  });

  it('pauses a new task of the same agent only after its own takeover outcome', () => {
    const next = apply(paused, created('T2'), started('R2', 'T2'));
    expect([...pausedTasks(next).keys()]).toEqual([TASK]);
    expect([...pausedTasks(apply(next, heldOutcome('R2', 'T2'))).keys()]).toEqual([TASK, 'T2']);
  });

  it('gives an open approval priority over the pause', () => {
    expect(pendingView(paused, true)?.phase).toBe('waiting');
  });

  it('shows an open question as its own phase, below an approval and above a pause', () => {
    expect(pendingView(running, false, true)).toMatchObject({ phase: 'question' });
    expect(pendingView(paused, false, true)?.phase).toBe('question');
    expect(pendingView(paused, true, true)?.phase).toBe('waiting');
    expect(pendingView(running, false, false)?.phase).toBe('thinking');
  });

  it('keeps a queued message queued while a question is open, and says why', () => {
    const queued = { ...running, phase: 'queued' as const };
    expect(pendingView(queued, false, true)?.phase).toBe('queued-question');
    expect(pendingView(queued, false, false)?.phase).toBe('queued');
  });

  describe('with fake timers', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('keeps a paused task from going still or stalled', () => {
      const dispatch = jest.fn();
      const room = apply(paused, created('T2'));
      const held = new Set(pausedTasks(room).keys());
      const view = renderHook(() => useTaskTimers(room, held, true, dispatch));
      jest.advanceTimersByTime(STALLED_AFTER_MS);
      expect(dispatch.mock.calls.map(([action]) => action.taskId as string)).not.toContain(TASK);
      expect(dispatch).toHaveBeenCalledWith({ type: 'taskPhase', taskId: 'T2', phase: 'still' });
      view.unmount();
    });
  });
});

describe('pausedText', () => {
  it('names the takeover time in the local clock format', () => {
    const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(
      new Date(TAKEN_AT),
    );
    expect(pausedText(TAKEN_AT)).toBe(
      `Paused while you control the desktop (since ${time}). Hand back control to continue.`,
    );
  });
});
