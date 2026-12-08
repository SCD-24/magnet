import { act, renderHook } from '@testing-library/react';
import type { Agent } from '../api';
import { useNewAgent } from './useNewAgent';

const NEW: Agent = { id: 'A9', handle: 'newbie', status: 'active' };

function setup() {
  const addAgent = jest.fn();
  const session = { addAgent, phase: 'ready', modelProvidersReady: true } as never;
  return { addAgent, hook: renderHook(() => useNewAgent(session, false)) };
}

describe('useNewAgent showThen', () => {
  it('runs the callback instead of opening the new agent, and closes the modal', () => {
    const { addAgent, hook } = setup();
    const then = jest.fn();
    act(() => hook.result.current.showThen(then));
    expect(hook.result.current.open).toBe(true);
    act(() => hook.result.current.created(NEW));
    expect(addAgent).toHaveBeenCalledWith(NEW);
    expect(then).toHaveBeenCalledWith(NEW);
    expect(hook.result.current.open).toBe(false);
    expect(hook.result.current.openAgent).toBeUndefined();
  });

  it('forgets the callback when the modal is closed, so a later New agent opens the chat', () => {
    const { hook } = setup();
    const then = jest.fn();
    act(() => hook.result.current.showThen(then));
    act(() => hook.result.current.hide());
    act(() => hook.result.current.show());
    act(() => hook.result.current.created(NEW));
    expect(then).not.toHaveBeenCalled();
    expect(hook.result.current.openAgent?.id).toBe('A9');
  });
});

describe('useNewAgent openExisting', () => {
  it('carries the panel section of the request, and a new nonce each time', () => {
    const { hook } = setup();
    act(() => hook.result.current.openExisting('A1', undefined, 'computer'));
    expect(hook.result.current.openAgent).toMatchObject({
      id: 'A1',
      section: 'computer',
      nonce: 1,
    });
    act(() => hook.result.current.openExisting('A1'));
    expect(hook.result.current.openAgent).toMatchObject({ id: 'A1', section: undefined, nonce: 2 });
  });
});
