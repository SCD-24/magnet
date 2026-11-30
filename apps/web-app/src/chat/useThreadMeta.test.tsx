import type { ThreadState } from '@magnet/api-contract';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Api, ApiEvent } from '../api';
import { forkedHeaderText, UNTITLED_PARENT } from './forkedHistory';
import type { ThreadsApi } from './threadsApi';
import { FORKED_FAILED_TEXT, useThreadMeta } from './useThreadMeta';

function stateOf(id: string, more: Partial<ThreadState> = {}): ThreadState {
  return {
    ...{ thread_id: id, agent_id: 'A1', title: null, archived_at: null, goal: null },
    ...{ parent_thread_id: null, parent_cutoff_at: null, version: 0 },
    ...more,
  };
}

function msg(id: string, thread: string, at: string, text: string, reply = false): ApiEvent {
  const type = reply ? 'agent.reply' : 'message.received';
  return { id, type, occurred_at: at, payload: { threadId: thread, text, agentId: 'A1' } };
}

/** P2 forked from P1 at 10:02; F forked from P2 at 10:05. */
const EVENTS: Record<string, ApiEvent[]> = {
  P1: [
    msg('E1', 'P1', '2026-11-30T10:00:00.000Z', 'first'),
    msg('E2', 'P1', '2026-11-30T10:02:00.000Z', 'kept reply', true),
    msg('E3', 'P1', '2026-11-30T10:03:00.000Z', 'after the fork'),
  ],
  P2: [
    msg('E4', 'P2', '2026-11-30T10:04:00.000Z', 'second'),
    {
      ...msg('E5', 'P2', '2026-11-30T10:04:30.000Z', 'side', true),
      payload: { threadId: 'P2', text: 's', side: true },
    },
    msg('E6', 'P2', '2026-11-30T10:05:00.000Z', 'its reply', true),
    msg('E7', 'P2', '2026-11-30T10:05:00.001Z', 'later'),
  ],
};

const STATES: Record<string, ThreadState> = {
  F: stateOf('F', {
    parent_thread_id: 'P2',
    parent_cutoff_at: '2026-11-30T10:05:00.000Z',
    goal: 'Ship',
  }),
  P2: stateOf('P2', {
    title: 'Plan',
    parent_thread_id: 'P1',
    parent_cutoff_at: '2026-11-30T10:02:00.000Z',
  }),
  P1: stateOf('P1'),
  N: stateOf('N'),
};

function apiWith(threads: Partial<ThreadsApi>): Api {
  const getThreadEvents = jest.fn((id: string) =>
    Promise.resolve({ events: EVENTS[id] ?? [], nextAfter: null }),
  );
  return { getThreadEvents, threads } as unknown as Api;
}

const getThreadState = jest.fn((id: string) => Promise.resolve(STATES[id] ?? stateOf(id)));

describe('useThreadMeta', () => {
  it('reads the state and shows the parents up to each fork point, muted, under the header', async () => {
    const api = apiWith({ getThreadState });
    const { result } = renderHook(() => useThreadMeta(api, 'F'));
    await waitFor(() => expect(result.current.forked.length).toBeGreaterThan(0));
    expect(result.current.state?.goal).toBe('Ship');
    const shown = result.current.forked.map(({ role, text, inherited }) => [role, text, inherited]);
    expect(shown).toEqual([
      ['note', forkedHeaderText('Plan'), undefined],
      ['user', 'first', true],
      ['agent', 'kept reply', true],
      ['user', 'second', true],
      ['agent', 'its reply', true],
    ]);
  });

  it('shows no inherited turns for a thread that is not a fork', async () => {
    const api = apiWith({ getThreadState });
    const { result } = renderHook(() => useThreadMeta(api, 'N'));
    await waitFor(() => expect(result.current.state?.thread_id).toBe('N'));
    expect(result.current.forked).toEqual([]);
  });

  it('says so when the parent could not be read', async () => {
    const failing = jest.fn((id: string) =>
      id === 'F' ? Promise.resolve(STATES.F) : Promise.reject(new Error('down')),
    );
    const { result } = renderHook(() => useThreadMeta(apiWith({ getThreadState: failing }), 'F'));
    await waitFor(() => expect(result.current.forked).toHaveLength(1));
    expect(result.current.forked[0]?.text).toBe(FORKED_FAILED_TEXT);
  });

  it('reads nothing while the thread is looked up', () => {
    const read = jest.fn();
    const { result } = renderHook(() =>
      useThreadMeta(apiWith({ getThreadState: read }), undefined),
    );
    expect(result.current.state).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('names an untitled parent', () => {
    expect(forkedHeaderText(null)).toBe(`Forked from ${UNTITLED_PARENT}`);
  });

  it('takes the state a command saved', async () => {
    const api = apiWith({ getThreadState });
    const { result } = renderHook(() => useThreadMeta(api, 'N'));
    await waitFor(() => expect(result.current.state).toBeDefined());
    act(() => result.current.setState(stateOf('N', { goal: 'New goal', version: 2 })));
    expect(result.current.state?.goal).toBe('New goal');
  });
});
