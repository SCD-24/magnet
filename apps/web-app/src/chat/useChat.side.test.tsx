import { act, renderHook } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import type { StreamHandlers } from '../stream';
import { useChat } from './useChat';
import { sideBody } from './useSideSend';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const ARCHIVED = new ApiError(409, 'conflict', 'thread_archived');

function setup(room?: { id: string }) {
  const handlers: { current?: StreamHandlers } = {};
  const postMessage = jest.fn().mockResolvedValue({ eventId: 'E0' });
  const api = {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage,
  } as unknown as Api;
  const stream = (h: StreamHandlers) => {
    handlers.current = h;
    return () => undefined;
  };
  const onUnauthorized = jest.fn();
  const deps = {
    agent: AGENT,
    api,
    room,
    stream,
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized,
  };
  const view = renderHook(() => useChat(deps));
  return { view, postMessage, handlers, onUnauthorized };
}

describe('useChat side questions', () => {
  it('posts a side question flagged side, adds no turn and leaves the chat idle', async () => {
    const { view, postMessage } = setup();
    await act(async () => undefined);
    await act(() => view.result.current.sendSide('why?'));
    expect(postMessage).toHaveBeenCalledWith({
      threadId: 'NEW',
      text: 'why?',
      side: true,
      targetAgentId: 'A1',
    });
    expect(view.result.current.state.turns).toEqual([]);
    expect(view.result.current.state.working).toBe(false);
  });

  it('marks the chat archived and rejects when the side question is refused', async () => {
    const { view, postMessage } = setup();
    await act(async () => undefined);
    postMessage.mockRejectedValue(ARCHIVED);
    await act(async () => {
      await expect(view.result.current.sendSide('why?')).rejects.toBe(ARCHIVED);
    });
    expect(view.result.current.archived).toBe(true);
  });

  it('marks the chat archived when a message is refused, and says so in the thread', async () => {
    const { view, postMessage } = setup();
    await act(async () => undefined);
    postMessage.mockRejectedValue(ARCHIVED);
    act(() => view.result.current.send('hello'));
    await act(async () => undefined);
    expect(view.result.current.archived).toBe(true);
    expect(view.result.current.state.turns.at(-1)?.text).toBe('Error: This chat is archived.');
    expect(view.result.current.state.working).toBe(false);
  });

  it('retries a side question whose agent had no version as a side question again', async () => {
    const { view, postMessage, handlers } = setup();
    await act(async () => undefined);
    act(() => view.result.current.send('main'));
    await act(async () => undefined);
    const payload = { threadId: 'NEW', text: 'why?', side: true };
    act(() => handlers.current?.onEvent({ id: 'M2', type: 'message.received', payload }));
    const abandoned = {
      threadId: 'NEW',
      code: 'missing_active_version',
      eventId: 'M2',
      agentId: 'A1',
    };
    act(() =>
      handlers.current?.onEvent({
        id: 'AB',
        type: 'agent_wake.event_abandoned',
        payload: abandoned,
      }),
    );
    expect(view.result.current.state.awaiting).toBe(1);
    postMessage.mockClear();
    act(() => view.result.current.retry('abandoned-M2-A1'));
    await act(async () => undefined);
    expect(postMessage).toHaveBeenCalledWith(sideBody({ agent: AGENT }, 'NEW', 'why?', 'A1'));
    expect(view.result.current.state.awaiting).toBe(1);
  });

  it('signs out on an expired session', async () => {
    const { view, postMessage, onUnauthorized } = setup();
    await act(async () => undefined);
    postMessage.mockRejectedValue(new ApiError(401, 'unauthorized'));
    await act(async () => {
      await expect(view.result.current.sendSide('why?')).rejects.toBeInstanceOf(ApiError);
    });
    expect(onUnauthorized).toHaveBeenCalled();
    expect(view.result.current.archived).toBe(false);
  });
});

describe('sideBody', () => {
  it('names the room member asked, and no one when none is given', () => {
    const deps = { agent: AGENT, room: { id: 'R1' } };
    expect(sideBody(deps, 'R1', '@ops q', 'A2')).toEqual({
      threadId: 'R1',
      text: '@ops q',
      side: true,
      targetAgentId: 'A2',
    });
    expect(sideBody(deps, 'R1', 'q')).toEqual({ threadId: 'R1', text: 'q', side: true });
  });
});
