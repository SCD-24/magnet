import { act, renderHook } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import type { StreamHandlers } from '../stream';
import { useChat, type ChatDeps } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const RESUME = { threadId: 'TH1', approvalId: 'AP1' } as unknown as NonNullable<ChatDeps['resume']>;

function reply(id: string, text: string) {
  return { id, type: 'agent.reply', payload: { threadId: 'TH1', text, agentId: 'A1' } };
}

function setup(getThreadEvents: jest.Mock, resume?: ChatDeps['resume']) {
  const handlers: { current?: StreamHandlers } = {};
  const onUnauthorized = jest.fn();
  const api = {
    getThreadEvents,
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn(),
  } as unknown as Api;
  const deps: ChatDeps = {
    agent: AGENT,
    api,
    stream: (h) => {
      handlers.current = h;
      return () => undefined;
    },
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized,
    resume,
  };
  const view = renderHook(() => useChat(deps));
  return { view, handlers, onUnauthorized };
}

describe('useChat history status', () => {
  it('is idle for a fresh thread', async () => {
    const get = jest.fn();
    const { view } = setup(get);
    await act(async () => undefined);
    expect(view.result.current.history).toBe('idle');
    act(() => view.result.current.retryHistory());
    expect(view.result.current.history).toBe('idle');
    expect(get).not.toHaveBeenCalled();
  });

  it('is loading then idle for a resumed thread, across pages', async () => {
    const get = jest
      .fn()
      .mockResolvedValueOnce({ events: [reply('R1', 'one')], nextAfter: 'P1' })
      .mockResolvedValueOnce({ events: [reply('R2', 'two')], nextAfter: null });
    const { view } = setup(get, RESUME);
    expect(view.result.current.history).toBe('loading');
    await act(async () => undefined);
    expect(view.result.current.history).toBe('idle');
    expect(get).toHaveBeenCalledTimes(2);
    expect(view.result.current.state.turns.map((t) => t.text)).toEqual(['one', 'two']);
  });

  it('shows an agent message once when history and the stream both deliver it', async () => {
    const item = {
      type: 'agent_message' as const,
      id: 'M1',
      thread_id: 'TH1',
      sender_agent_id: 'A1',
      recipient_agent_id: 'A2',
      correlation_id: 'C1',
      hop: 1,
      text: 'handoff',
      created_at: '2026-01-02T03:04:05.000Z',
    };
    const get = jest
      .fn()
      .mockResolvedValue({ events: [reply('R1', 'one'), item], nextAfter: null });
    const { view, handlers } = setup(get, RESUME);
    await act(async () => undefined);
    act(() => handlers.current?.onEvent(item));
    act(() => handlers.current?.onEvent({ ...item, id: 'M2', text: 'live only' }));
    const turns = view.result.current.state.turns;
    expect(turns.map((t) => [t.id, t.role])).toEqual([
      ['R1', 'agent'],
      ['M1', 'agent-message'],
      ['M2', 'agent-message'],
    ]);
    expect(turns[2].text).toBe('live only');
  });

  it('errors on failure and recovers on retry', async () => {
    const get = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ events: [reply('R1', 'one')], nextAfter: null });
    const { view, onUnauthorized } = setup(get, RESUME);
    await act(async () => undefined);
    expect(view.result.current.history).toBe('error');
    expect(onUnauthorized).not.toHaveBeenCalled();
    act(() => view.result.current.retryHistory());
    expect(view.result.current.history).toBe('loading');
    await act(async () => undefined);
    expect(view.result.current.history).toBe('idle');
    expect(view.result.current.state.turns).toHaveLength(1);
  });

  it('signs out on unauthorized without setting error', async () => {
    const get = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { view, onUnauthorized } = setup(get, RESUME);
    await act(async () => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(view.result.current.history).not.toBe('error');
  });

  it('keeps idle when a reconnect catch-up fails after a successful load', async () => {
    const get = jest.fn().mockResolvedValueOnce({ events: [], nextAfter: null });
    const { view, handlers } = setup(get, RESUME);
    await act(async () => undefined);
    get.mockRejectedValueOnce(new Error('down'));
    await act(async () => handlers.current?.onReconnect());
    expect(get).toHaveBeenCalledTimes(2);
    expect(view.result.current.history).toBe('idle');
  });
});
