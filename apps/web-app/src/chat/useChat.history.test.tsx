import { act } from '@testing-library/react';
import { ApiError } from '../api';
import {
  latestPage,
  olderPage,
  opened,
  reply,
  said,
  settle,
  setup,
  taskCreated,
  texts,
} from './historyChat-harness';

describe('useChat opening a thread', () => {
  it('is idle for a fresh thread and fetches nothing', async () => {
    const latest = jest.fn();
    const { view } = setup({ latest, deps: { resume: undefined } });
    await settle();
    expect(view.result.current.history).toBe('idle');
    act(() => view.result.current.retryHistory());
    expect(view.result.current.history).toBe('idle');
    expect(view.result.current.previous.hasPrevious).toBe(false);
    expect(latest).not.toHaveBeenCalled();
  });

  it('makes one history request for the latest page', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E01', 'one')], 'C1'));
    const { view, before } = setup({ latest });
    expect(view.result.current.history).toBe('loading');
    await settle();
    expect(view.result.current.history).toBe('idle');
    expect(latest).toHaveBeenCalledTimes(1);
    expect(latest).toHaveBeenCalledWith('TH1');
    expect(before).not.toHaveBeenCalled();
    expect(texts(view)).toEqual(['one']);
    expect(view.result.current.previous).toMatchObject({ hasPrevious: true, status: 'idle' });
  });

  it('shows a running task older than the page as working', async () => {
    const open = [taskCreated('E01', 'T1')];
    const latest = jest.fn().mockResolvedValue(latestPage([said('E05', 'hello')], 'C1', open));
    const { view } = setup({ latest });
    await settle();
    expect(view.result.current.state).toMatchObject({ pending: ['T1'], working: true });
  });

  it('pages older while the latest page is empty, and stops at the first items', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([], 'C1'));
    const before = jest
      .fn()
      .mockResolvedValueOnce(olderPage([], 'C2'))
      .mockResolvedValueOnce(olderPage([reply('E01', 'old')], 'C3'));
    const { view } = setup({ latest, before });
    await settle();
    expect(before.mock.calls).toEqual([
      ['TH1', 'C1'],
      ['TH1', 'C2'],
    ]);
    expect(texts(view)).toEqual(['old']);
    expect(view.result.current.previous.hasPrevious).toBe(true);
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
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E01', 'one'), item], null));
    const { view, handlers } = setup({ latest });
    await settle();
    act(() => handlers.current?.onEvent(item));
    act(() => handlers.current?.onEvent({ ...item, id: 'M2', text: 'live only' }));
    const turns = view.result.current.state.turns;
    expect(turns.map((t) => [t.id, t.role])).toEqual([
      ['E01', 'agent'],
      ['M1', 'agent-message'],
      ['M2', 'agent-message'],
    ]);
    expect(turns[2].text).toBe('live only');
  });

  it('errors on failure, keeps shown messages and recovers on retry', async () => {
    const latest = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(latestPage([reply('E01', 'one'), reply('E09', 'live')], null));
    const { view, handlers, onUnauthorized } = setup({ latest });
    act(() => handlers.current?.onEvent(reply('E09', 'live')));
    await settle();
    expect(view.result.current.history).toBe('error');
    expect(texts(view)).toEqual(['live']);
    expect(onUnauthorized).not.toHaveBeenCalled();
    act(() => view.result.current.retryHistory());
    expect(view.result.current.history).toBe('loading');
    await settle();
    expect(view.result.current.history).toBe('idle');
    expect(texts(view)).toEqual(['live', 'one']);
  });

  it('signs out on unauthorized without setting error', async () => {
    const latest = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { view, onUnauthorized } = setup({ latest });
    await settle();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(view.result.current.history).not.toBe('error');
  });

  it('shows a message sent before the window loaded once, after older history', async () => {
    const latest = jest
      .fn()
      .mockResolvedValue(latestPage([reply('E05', 'live'), said('E06', 'hi')], 'C1'));
    const before = jest.fn().mockResolvedValue(olderPage([reply('E01', 'old')], null));
    const { view, handlers } = setup({ latest, before });
    act(() => handlers.current?.onEvent(reply('E05', 'live')));
    act(() => view.result.current.send('hi'));
    await settle();
    act(() => view.result.current.previous.load());
    await settle();
    expect(texts(view)).toEqual(['old', 'live', 'hi']);
  });
});

describe('useChat reconnect catch-up', () => {
  it('walks older pages only until one holds known history', async () => {
    const before = jest.fn();
    const { view, handlers, latest } = await opened(before);
    latest.mockResolvedValueOnce(latestPage([reply('E08'), reply('E09')], 'C2'));
    before.mockResolvedValueOnce(olderPage([reply('E06'), reply('E07')], 'C3'));
    await act(async () => handlers.current?.onReconnect());
    expect(before.mock.calls).toEqual([['TH1', 'C2']]);
    expect(texts(view)).toEqual(['E05', 'E06', 'E07', 'E08', 'E09']);
    before.mockResolvedValueOnce(olderPage([reply('E01')], null));
    act(() => view.result.current.previous.load());
    await settle();
    expect(before).toHaveBeenLastCalledWith('TH1', 'C1');
    expect(view.result.current.previous.hasPrevious).toBe(false);
  });

  it('does not stop at items the stream delivered during the gap', async () => {
    const before = jest.fn();
    const { view, handlers, latest } = await opened(before);
    act(() => handlers.current?.onEvent(reply('E09')));
    latest.mockResolvedValueOnce(latestPage([reply('E08'), reply('E09')], 'C2'));
    before.mockResolvedValueOnce(olderPage([reply('E06'), reply('E07')], 'C3'));
    await act(async () => handlers.current?.onReconnect());
    expect(before).toHaveBeenCalledTimes(1);
    expect(texts(view)).toContain('E07');
  });

  it('does not count open tasks as known history, and reaching the start ends the previous', async () => {
    const open = [taskCreated('E01', 'T1')];
    const latest = jest.fn().mockResolvedValueOnce(latestPage([reply('E05')], 'C1', open));
    const before = jest.fn();
    const { view, handlers } = setup({ latest, before });
    await settle();
    latest.mockResolvedValueOnce(latestPage([taskCreated('E01', 'T1'), reply('E09')], 'C2'));
    before.mockResolvedValueOnce(olderPage([reply('E07')], null));
    await act(async () => handlers.current?.onReconnect());
    expect(before).toHaveBeenCalledTimes(1);
    expect(texts(view)).toContain('E07');
    expect(view.result.current.previous.hasPrevious).toBe(false);
  });

  it('applies nothing from a walk that failed, so the next one walks the whole gap', async () => {
    const before = jest.fn();
    const { view, handlers, latest } = await opened(before);
    latest.mockResolvedValue(latestPage([reply('E08'), reply('E09')], 'C2'));
    before.mockRejectedValueOnce(new Error('down'));
    await act(async () => handlers.current?.onReconnect());
    expect(texts(view)).toEqual(['E05', 'E06']);
    expect(view.result.current.history).toBe('idle');
    before.mockResolvedValueOnce(olderPage([reply('E06'), reply('E07')], 'C3'));
    await act(async () => handlers.current?.onReconnect());
    expect(before).toHaveBeenCalledTimes(2);
    expect(texts(view)).toEqual(['E05', 'E06', 'E07', 'E08', 'E09']);
  });

  it('signs out when the catch-up is unauthorized', async () => {
    const { handlers, latest, onUnauthorized } = await opened();
    latest.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    await act(async () => handlers.current?.onReconnect());
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('useChat load previous', () => {
  it('prepends the next older page, one request at a time', async () => {
    const before = jest.fn().mockResolvedValueOnce(olderPage([reply('E03'), reply('E04')], 'C0'));
    const { view } = await opened(before);
    act(() => {
      view.result.current.previous.load();
      view.result.current.previous.load();
    });
    expect(view.result.current.previous.status).toBe('loading');
    await settle();
    expect(before.mock.calls).toEqual([['TH1', 'C1']]);
    expect(texts(view)).toEqual(['E03', 'E04', 'E05', 'E06']);
    expect(view.result.current.previous).toMatchObject({ hasPrevious: true, status: 'idle' });
  });

  it('shows an error, keeps the shown messages, and retries', async () => {
    const before = jest
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(olderPage([reply('E04')], null));
    const { view } = await opened(before);
    act(() => view.result.current.previous.load());
    await settle();
    expect(view.result.current.previous.status).toBe('error');
    expect(texts(view)).toEqual(['E05', 'E06']);
    act(() => view.result.current.previous.load());
    await settle();
    expect(texts(view)).toEqual(['E04', 'E05', 'E06']);
    expect(view.result.current.previous).toMatchObject({ hasPrevious: false, status: 'idle' });
  });

  it('signs out on unauthorized without showing an error', async () => {
    const before = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { view, onUnauthorized } = await opened(before);
    act(() => view.result.current.previous.load());
    await settle();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(view.result.current.previous.status).not.toBe('error');
  });

  it('errors instead of looping when the cursor does not advance', async () => {
    const before = jest.fn().mockResolvedValue(olderPage([], 'C1'));
    const { view } = await opened(before);
    act(() => view.result.current.previous.load());
    await settle();
    expect(before).toHaveBeenCalledTimes(1);
    expect(view.result.current.previous.status).toBe('error');
  });

  it('drops a page that arrives after the history restarted', async () => {
    let resolve: (page: unknown) => void = () => undefined;
    const before = jest.fn().mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const { view, latest, deps } = await opened(before);
    act(() => view.result.current.previous.load());
    latest.mockResolvedValueOnce(latestPage([reply('E05'), reply('E06')], 'C1'));
    view.rerender({ ...deps, stream: () => () => undefined });
    await settle();
    await act(async () => resolve(olderPage([reply('E02', 'stale')], null)));
    expect(texts(view)).not.toContain('stale');
  });
});

describe('useChat deep link', () => {
  const REOPEN = { threadId: 'TH1', messageId: 'E02' };
  const deps = { resume: undefined, reopen: REOPEN };

  it('loads older pages until the target message is present', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E09')], 'C1'));
    const before = jest
      .fn()
      .mockResolvedValueOnce(olderPage([reply('E05')], 'C2'))
      .mockResolvedValueOnce(olderPage([reply('E02'), reply('E03')], 'C3'));
    const { view } = setup({ latest, before, deps });
    await settle();
    expect(before.mock.calls).toEqual([
      ['TH1', 'C1'],
      ['TH1', 'C2'],
    ]);
    expect(texts(view)).toEqual(['E02', 'E03', 'E05', 'E09']);
    expect(view.result.current.previous.hasPrevious).toBe(true);
  });

  it('stops at the start of the thread when the target is missing', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E09')], 'C1'));
    const before = jest.fn().mockResolvedValueOnce(olderPage([reply('E05')], null));
    const { view } = setup({ latest, before, deps });
    await settle();
    expect(before).toHaveBeenCalledTimes(1);
    expect(view.result.current.previous.hasPrevious).toBe(false);
  });

  it('stops on an error', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E09')], 'C1'));
    const before = jest.fn().mockRejectedValue(new Error('down'));
    const { view } = setup({ latest, before, deps });
    await settle();
    expect(before).toHaveBeenCalledTimes(1);
    expect(view.result.current.previous.status).toBe('error');
  });

  it('stops when the conversation closes', async () => {
    let resolve: (page: unknown) => void = () => undefined;
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E09')], 'C1'));
    const before = jest.fn().mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const { view } = setup({ latest, before, deps });
    await settle();
    view.unmount();
    await act(async () => resolve(olderPage([reply('E05')], 'C2')));
    expect(before).toHaveBeenCalledTimes(1);
  });
});
