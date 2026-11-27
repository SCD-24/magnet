import { act, renderHook } from '@testing-library/react';
import type { Agent, ApiEvent, ThreadItem } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import { loadIds, saveIds } from './railPrefs';
import { SETTLE_MS } from './agentActivity';
import { useRailState } from './useRailState';

const A = { id: 'a', handle: 'alpha' } as Agent;
const B = { id: 'b', handle: 'beta' } as Agent;

function fakeStream() {
  const close = jest.fn();
  let handlers: StreamHandlers | undefined;
  const stream: StreamFactory = (given) => {
    handlers = given;
    return close;
  };
  const emit = (event: Partial<ApiEvent>): void =>
    act(() => handlers?.onEvent({ id: 'E', type: 'agent.reply', payload: {}, ...event }));
  const emitItem = (item: ThreadItem): void => act(() => handlers?.onEvent(item));
  const reconnect = (): void => act(() => handlers?.onReconnect());
  return { stream, emit, emitItem, reconnect, close };
}

function setup(selectedId = 'a', scope = 'ann') {
  const fake = fakeStream();
  const view = renderHook(
    (props: { selectedId: string; inRoom?: boolean }) =>
      useRailState({ agents: [A, B], ...props, stream: fake.stream, scope }),
    { initialProps: { selectedId } as { selectedId: string; inRoom?: boolean } },
  );
  return { ...fake, ...view };
}

beforeEach(() => window.localStorage.clear());
afterEach(() => jest.restoreAllMocks());

describe('useRailState hidden', () => {
  it('hides an agent and persists it per scope', () => {
    const { result } = setup();
    act(() => result.current.hide('b'));
    expect([...result.current.hiddenIds]).toEqual(['b']);
    expect(loadIds('hidden', 'ann')).toEqual(['b']);
    expect(loadIds('hidden', 'bob')).toEqual([]);
  });

  it('unhides an agent and persists it', () => {
    saveIds('hidden', 'ann', ['b']);
    const { result } = setup();
    act(() => result.current.unhide('b'));
    expect(result.current.hiddenIds.size).toBe(0);
    expect(loadIds('hidden', 'ann')).toEqual([]);
    act(() => result.current.unhide('zzz'));
    expect(result.current.hiddenIds.size).toBe(0);
  });

  it('restores stored hidden ids and ignores other users', () => {
    saveIds('hidden', 'ann', ['b']);
    saveIds('hidden', 'bob', ['a']);
    expect([...setup('a', 'ann').result.current.hiddenIds]).toEqual(['b']);
    expect([...setup('b', 'bob').result.current.hiddenIds]).toEqual(['a']);
  });

  it('works with unavailable storage', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const { result } = setup();
    act(() => result.current.hide('b'));
    expect(result.current.hiddenIds.has('b')).toBe(true);
  });
});

describe('useRailState unread', () => {
  it('marks only non-selected known agents unread', () => {
    const { result, emit } = setup('a');
    emit({ payload: { agentId: 'a' } });
    emit({ payload: { agentId: 'zzz' } });
    emit({ type: 'task.created', payload: { agentId: 'b' } });
    expect(result.current.unreadIds.size).toBe(0);
    emit({ payload: { agentId: 'b' } });
    expect([...result.current.unreadIds]).toEqual(['b']);
    expect(loadIds('unread', 'ann')).toEqual(['b']);
  });

  it('ignores agent_message items without throwing', () => {
    const fake = fakeStream();
    const { result } = renderHook(() =>
      useRailState({ agents: [A, B], selectedId: 'a', stream: fake.stream, scope: 'ann' }),
    );
    const item = {
      type: 'agent_message' as const,
      id: 'M1',
      thread_id: 'th',
      sender_agent_id: 'b',
      recipient_agent_id: 'a',
      correlation_id: 'C1',
      hop: 0,
      text: 'hi',
      created_at: '2026-01-02T03:04:05.000Z',
    };
    expect(() => fake.emitItem(item)).not.toThrow();
    expect(() => fake.emitItem({ ...item, hop: -1 } as never)).not.toThrow();
    expect(result.current.unreadIds.size).toBe(0);
  });

  it('falls back to the event agent_id', () => {
    const { result, emit } = setup('a');
    emit({ agent_id: 'b' });
    expect(result.current.unreadIds.has('b')).toBe(true);
  });

  it('clears on select and on markRead', () => {
    const { result, emit, rerender } = setup('a');
    emit({ payload: { agentId: 'b' } });
    act(() => result.current.markRead('b'));
    expect(result.current.unreadIds.size).toBe(0);
    emit({ payload: { agentId: 'b' } });
    rerender({ selectedId: 'b' });
    expect(result.current.unreadIds.size).toBe(0);
  });

  it('keeps one stream across selections and closes it on unmount', () => {
    const { rerender, unmount, close } = setup('a');
    rerender({ selectedId: 'b' });
    expect(close).not.toHaveBeenCalled();
    unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('useRailState working-for', () => {
  const message = {
    type: 'agent_message' as const,
    id: 'M1',
    thread_id: 'th',
    sender_agent_id: 'b',
    recipient_agent_id: 'a',
    correlation_id: 'C1',
    hop: 0,
    text: 'hi',
    created_at: '2026-01-02T03:04:05.000Z',
  };
  const created = {
    type: 'task.created',
    payload: { taskId: 'T1', ownerAgentId: 'a', threadId: 'th' },
  };

  it('starts on the woken task and clears on completion without a second subscription', () => {
    const fake = fakeStream();
    const subscribe = jest.fn(fake.stream);
    const { result } = renderHook(() =>
      useRailState({ agents: [A, B], selectedId: 'b', stream: subscribe, scope: 'ann' }),
    );
    expect(result.current.workingFor).toEqual({});
    fake.emitItem(message);
    fake.emit(created);
    expect(result.current.workingFor).toEqual({
      a: { senderAgentId: 'b', messageId: 'M1', threadId: 'th', taskId: 'T1' },
    });
    fake.emit({ id: 'D1', type: 'task.completed', payload: { taskId: 'T1' } });
    expect(result.current.workingFor).toEqual({});
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps the unread behaviour while tracking', () => {
    const { result, emitItem, emit } = setup('b');
    emitItem(message);
    emit({ payload: { agentId: 'a', taskId: 'T1' } });
    expect(result.current.unreadIds.has('a')).toBe(true);
  });

  it('reloads the rail on reconnect: statuses may be stale, new events rebuild them', () => {
    const { result, emitItem, emit, reconnect } = setup('b');
    emitItem(message);
    emit(created);
    expect(Object.keys(result.current.workingFor)).toEqual(['a']);
    reconnect();
    expect(result.current.workingFor).toEqual({});
    emitItem(message);
    emit(created);
    expect(Object.keys(result.current.workingFor)).toEqual(['a']);
  });

  it('keeps the unread flags across a reconnect', () => {
    const { result, emit, reconnect } = setup('a');
    emit({ payload: { agentId: 'b' } });
    reconnect();
    expect([...result.current.unreadIds]).toEqual(['b']);
  });
});

describe('useRailState activity', () => {
  afterEach(() => jest.useRealTimers());

  it('tracks each agent from the same stream and drops done after a few seconds', () => {
    jest.useFakeTimers();
    const { result, emit } = setup('a');
    expect(result.current.activity).toEqual({});
    emit({ type: 'task.created', payload: { taskId: 'T1', ownerAgentId: 'b', threadId: 'th' } });
    expect(result.current.activity).toEqual({ b: 'thinking' });
    emit({ id: 'D', type: 'task.completed', payload: { taskId: 'T1' } });
    expect(result.current.activity).toEqual({ b: 'done' });
    act(() => {
      jest.advanceTimersByTime(SETTLE_MS);
    });
    expect(result.current.activity).toEqual({});
  });

  it('keeps blocked past the settle delay until that agent is selected', () => {
    jest.useFakeTimers();
    const { result, emit, rerender } = setup('a');
    emit({ type: 'task.created', payload: { taskId: 'T1', ownerAgentId: 'b', threadId: 'th' } });
    emit({ id: 'F', type: 'task.failed', payload: { taskId: 'T1' } });
    act(() => {
      jest.advanceTimersByTime(SETTLE_MS);
    });
    expect(result.current.activity).toEqual({ b: 'blocked' });
    rerender({ selectedId: 'b' });
    expect(result.current.activity).toEqual({});
  });

  it('keeps blocked on another agent past the settle time, and clears it on its next task', () => {
    jest.useFakeTimers();
    const { result, emit } = setup('a');
    emit({ type: 'task.created', payload: { taskId: 'T1', ownerAgentId: 'b', threadId: 'th' } });
    emit({ id: 'F', type: 'task.failed', payload: { taskId: 'T1' } });
    act(() => {
      jest.advanceTimersByTime(SETTLE_MS * 5);
    });
    expect(result.current.activity).toEqual({ b: 'blocked' });
    emit({ type: 'task.created', payload: { taskId: 'T2', ownerAgentId: 'b', threadId: 'th' } });
    expect(result.current.activity).toEqual({ b: 'thinking' });
  });

  it('keeps blocked on the already selected agent, with no timer, until it is selected again', () => {
    jest.useFakeTimers();
    const { result, emit, rerender } = setup('a');
    emit({ type: 'task.created', payload: { taskId: 'T1', ownerAgentId: 'a', threadId: 'th' } });
    emit({ id: 'F', type: 'task.failed', payload: { taskId: 'T1' } });
    act(() => {
      jest.advanceTimersByTime(SETTLE_MS * 5);
    });
    expect(result.current.activity).toEqual({ a: 'blocked' });
    rerender({ selectedId: 'b' });
    expect(result.current.activity).toEqual({ a: 'blocked' });
    rerender({ selectedId: 'a' });
    expect(result.current.activity).toEqual({});
  });

  it('drops blocked on dismissBlocked, and on returning from a room to the selected agent', () => {
    const { result, emit, rerender } = setup('a');
    const fail = (taskId: string): void => {
      emit({ type: 'task.created', payload: { taskId, ownerAgentId: 'a', threadId: 'th' } });
      emit({ id: `F${taskId}`, type: 'task.failed', payload: { taskId } });
    };
    fail('T1');
    act(() => result.current.dismissBlocked('a'));
    expect(result.current.activity).toEqual({});
    rerender({ selectedId: 'a', inRoom: true });
    fail('T2');
    expect(result.current.activity).toEqual({ a: 'blocked' });
    rerender({ selectedId: 'a', inRoom: false });
    expect(result.current.activity).toEqual({});
  });

  it('forgets what agents were doing when the stream reconnects, but keeps blocked', () => {
    const { result, emit, reconnect } = setup('a');
    emit({ type: 'task.created', payload: { taskId: 'T1', ownerAgentId: 'b', threadId: 'th' } });
    emit({ type: 'task.created', payload: { taskId: 'T2', ownerAgentId: 'a', threadId: 'th' } });
    emit({ id: 'F', type: 'task.failed', payload: { taskId: 'T2' } });
    reconnect();
    expect(result.current.activity).toEqual({ a: 'blocked' });
  });
});
