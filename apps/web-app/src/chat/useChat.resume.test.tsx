import { act, renderHook } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import { useChat, type ChatDeps } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };

function thread(id: string) {
  return { thread_id: id, last_event_id: 'E1', last_activity_at: '2026-01-02T03:04:05.000Z' };
}

function reply(id: string, text: string) {
  return { id, type: 'agent.reply', payload: { threadId: 'TH9', text, agentId: 'A1' } };
}

function setup(listAgentThreads: jest.Mock, extra: Partial<ChatDeps> = {}) {
  const streams = jest.fn();
  const postMessage = jest.fn().mockResolvedValue({ eventId: 'E0' });
  const getLatestThreadEvents = jest
    .fn()
    .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] });
  const onUnauthorized = jest.fn();
  const api = {
    listAgentThreads,
    getLatestThreadEvents,
    postMessage,
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  } as unknown as Api;
  const deps: ChatDeps = {
    agent: AGENT,
    api,
    stream: () => {
      streams();
      return () => undefined;
    },
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized,
    ...extra,
  };
  const view = renderHook(() => useChat(deps));
  return { view, streams, postMessage, getLatestThreadEvents, onUnauthorized };
}

describe('useChat latest-thread lookup', () => {
  it('reopens the latest thread and loads its history', async () => {
    const list = jest.fn().mockResolvedValue({ threads: [thread('TH9')] });
    const { view, postMessage, getLatestThreadEvents, streams } = setup(list);
    expect(view.result.current.history).toBe('loading');
    getLatestThreadEvents.mockResolvedValue({
      events: [reply('R1', 'welcome back')],
      prevBefore: null,
      openTasks: [],
    });
    await act(async () => undefined);
    expect(list).toHaveBeenCalledWith('A1', { limit: 1 });
    expect(getLatestThreadEvents).toHaveBeenCalledWith('TH9');
    expect(view.result.current.history).toBe('idle');
    expect(view.result.current.state.turns.map((t) => t.text)).toEqual(['welcome back']);
    expect(streams).toHaveBeenCalledTimes(1);
    act(() => view.result.current.send('hello'));
    expect(postMessage).toHaveBeenCalledWith({
      threadId: 'TH9',
      text: 'hello',
      targetAgentId: 'A1',
    });
  });

  it('starts a fresh thread when there is none', async () => {
    const list = jest.fn().mockResolvedValue({ threads: [] });
    const { view, postMessage, getLatestThreadEvents } = setup(list);
    await act(async () => undefined);
    expect(view.result.current.history).toBe('idle');
    expect(getLatestThreadEvents).not.toHaveBeenCalled();
    act(() => view.result.current.send('hello'));
    expect(postMessage).toHaveBeenCalledWith({
      threadId: 'NEW',
      text: 'hello',
      targetAgentId: 'A1',
    });
  });

  it('blocks sending until the lookup resolves', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    const list = jest.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    const { view, postMessage, streams } = setup(list);
    expect(view.result.current.posting).toBe(true);
    act(() => view.result.current.send('too early'));
    expect(postMessage).not.toHaveBeenCalled();
    expect(streams).not.toHaveBeenCalled();
    await act(async () => resolve({ threads: [] }));
    expect(view.result.current.posting).toBe(false);
    act(() => view.result.current.send('now'));
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('shows the history error and retries when the lookup fails', async () => {
    const list = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ threads: [thread('TH9')] });
    const { view, postMessage, onUnauthorized } = setup(list);
    await act(async () => undefined);
    expect(view.result.current.history).toBe('error');
    expect(onUnauthorized).not.toHaveBeenCalled();
    act(() => view.result.current.send('hello'));
    expect(postMessage).not.toHaveBeenCalled();
    act(() => view.result.current.retryHistory());
    expect(view.result.current.history).toBe('loading');
    await act(async () => undefined);
    expect(view.result.current.history).toBe('idle');
    act(() => view.result.current.send('hello'));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'TH9' }));
  });

  it('signs out when the lookup is unauthorized', async () => {
    const list = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { view, onUnauthorized } = setup(list);
    await act(async () => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(view.result.current.history).not.toBe('error');
  });

  it('skips the lookup for a room, a step-up resume and a reopened thread', async () => {
    const targets: Partial<ChatDeps>[] = [
      { room: { id: 'RM1' } },
      { resume: { threadId: 'TH1', approvalId: 'AP1' } as unknown as ChatDeps['resume'] },
      { focus: { threadId: 'TH2', approvalId: 'AP2' } as unknown as ChatDeps['focus'] },
      { reopen: { threadId: 'TH3', messageId: 'M1' } },
    ];
    for (const extra of targets) {
      const list = jest.fn().mockResolvedValue({ threads: [thread('TH9')] });
      const { postMessage, getLatestThreadEvents, view } = setup(list, extra);
      await act(async () => undefined);
      expect(list).not.toHaveBeenCalled();
      expect(getLatestThreadEvents).toHaveBeenCalled();
      act(() => view.result.current.send('hi'));
      expect(postMessage).toHaveBeenCalled();
    }
  });
});
