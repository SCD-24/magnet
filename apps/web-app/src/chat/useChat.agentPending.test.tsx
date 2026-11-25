import { act, renderHook } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { StreamHandlers } from '../stream';
import { agentPendings } from './chatState';
import { STALLED_AFTER_MS, STILL_WORKING_AFTER_MS, useChat } from './useChat';

const ROOM = 'room-1';
const LEAD: Agent = { id: 'A', handle: 'atlas', status: 'active' };

function setup() {
  const handlers: { current?: StreamHandlers } = {};
  const api = {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue(undefined),
    cancelTasks: jest.fn().mockResolvedValue({ task_ids: ['T1'] }),
  } as unknown as Api;
  const deps = {
    agent: LEAD,
    api,
    stream: (h: StreamHandlers) => {
      handlers.current = h;
      return () => undefined;
    },
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized: jest.fn(),
    room: { id: ROOM },
  };
  const view = renderHook(() => useChat(deps));
  const emit = (event: { id: string; type: string; payload: Record<string, unknown> }): void =>
    act(() => handlers.current?.onEvent(event));
  return { view, emit, api };
}

const created = (taskId: string, ownerAgentId: string) => ({
  id: `C-${taskId}`,
  type: 'task.created',
  payload: { taskId, threadId: ROOM, ownerAgentId },
});

const phases = (view: ReturnType<typeof setup>['view']) =>
  agentPendings(view.result.current.state).map((item) => `${item.agentId}:${item.phase}`);

describe('useChat room: one clock per woken agent', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  // In steps, so each phase change re-renders and arms the next timer, as real time would.
  const advance = (ms: number): void => {
    for (let left = ms; left > 0; left -= 1_000) {
      act(() => {
        jest.advanceTimersByTime(Math.min(1_000, left));
      });
    }
  };

  async function twoWoken() {
    const ctx = setup();
    await act(async () => undefined);
    ctx.emit(created('T1', 'A'));
    ctx.emit(created('T2', 'B'));
    return ctx;
  }

  it('shows both placeholders at once, then still working for each from its own start', async () => {
    const { view } = await twoWoken();
    expect(phases(view)).toEqual(['A:thinking', 'B:thinking']);
    advance(STILL_WORKING_AFTER_MS);
    expect(phases(view)).toEqual(['A:still', 'B:still']);
  });

  it('stops the timer of an agent that replied while the slower one goes on to still and stalled', async () => {
    const { view, emit } = await twoWoken();
    advance(2_000);
    emit({
      id: 'R-T2',
      type: 'agent.reply',
      payload: { taskId: 'T2', threadId: ROOM, agentId: 'B', text: 'done' },
    });
    expect(phases(view)).toEqual(['A:thinking']);
    advance(STILL_WORKING_AFTER_MS - 2_000);
    expect(phases(view)).toEqual(['A:still']);
    advance(STALLED_AFTER_MS - STILL_WORKING_AFTER_MS);
    expect(phases(view)).toEqual(['A:stalled']);
  });

  it('stalls one agent without touching the other, whose event restarted its own clock', async () => {
    const { view, emit } = await twoWoken();
    advance(STALLED_AFTER_MS - 10_000);
    emit({ id: 'P-T2', type: 'task.progress', payload: { taskId: 'T2', threadId: ROOM } });
    advance(10_000);
    expect(phases(view)).toEqual(['A:stalled', 'B:thinking']);
    expect(view.result.current.state.phase).toBe('thinking');
  });

  it('stops one agent’s task only, once the server cancelled it', async () => {
    const { view, emit, api } = await twoWoken();
    await act(async () => view.result.current.cancelTask('T1'));
    expect(api.cancelTasks).toHaveBeenCalledWith(['T1']);
    expect(view.result.current.state.stopping).toEqual({ T1: 'stopping' });
    emit({ id: 'X-T1', type: 'task.cancelled', payload: { taskId: 'T1', threadId: ROOM } });
    expect(phases(view)).toEqual(['B:thinking']);
  });
});
