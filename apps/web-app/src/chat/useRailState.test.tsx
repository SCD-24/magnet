import { act, renderHook } from '@testing-library/react';
import type { Agent, ApiEvent } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import { loadIds, saveIds } from './railPrefs';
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
  return { stream, emit, close };
}

function setup(selectedId = 'a', scope = 'ann') {
  const fake = fakeStream();
  const view = renderHook(
    (props: { selectedId: string }) =>
      useRailState({ agents: [A, B], selectedId: props.selectedId, stream: fake.stream, scope }),
    { initialProps: { selectedId } },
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
