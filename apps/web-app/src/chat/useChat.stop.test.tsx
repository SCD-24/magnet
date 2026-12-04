import { act, renderHook } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import type { StreamHandlers } from '../stream';
import { STOP_FAILED_TEXT, STOP_TIMEOUT_MS } from './stopState';
import { useChat } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const THREAD = 'NEW';

function setup(cancelTasks: jest.Mock = jest.fn().mockResolvedValue({ task_ids: [] })) {
  const handlers: { current?: StreamHandlers } = {};
  const postMessage = jest.fn().mockResolvedValue(undefined);
  const api = {
    getLatestThreadEvents: jest.fn(),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage,
    cancelTasks,
  } as unknown as Api;
  const stream = (h: StreamHandlers) => {
    handlers.current = h;
    return () => undefined;
  };
  const onUnauthorized = jest.fn();
  const deps = {
    agent: AGENT,
    api,
    stream,
    newId: () => THREAD,
    stepUp: jest.fn(),
    onUnauthorized,
  };
  const view = renderHook(() => useChat(deps));
  const emit = (id: string, type: string, taskId: string): void =>
    act(() => handlers.current?.onEvent({ id, type, payload: { taskId, threadId: THREAD } }));
  return { view, emit, postMessage, cancelTasks, onUnauthorized };
}

/** Two messages sent: T1 runs, T2 is queued behind it. */
async function twoPending(ctx: ReturnType<typeof setup>) {
  await act(async () => undefined);
  act(() => ctx.view.result.current.send('first'));
  act(() => ctx.view.result.current.send('second'));
  await act(async () => undefined);
  ctx.emit('C1', 'task.created', 'T1');
  ctx.emit('C2', 'task.created', 'T2');
}

const notes = (ctx: ReturnType<typeof setup>) =>
  ctx.view.result.current.state.turns.filter((turn) => turn.role === 'note');

describe('useChat Stop', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('cancels the running task only, shows Stopping… and closes on task.cancelled', async () => {
    const ctx = setup();
    await twoPending(ctx);
    await act(async () => ctx.view.result.current.cancel());
    expect(ctx.cancelTasks).toHaveBeenCalledWith(['T1']);
    expect(ctx.view.result.current.pending?.stop).toBe('stopping');
    expect(notes(ctx)).toEqual([]);
    ctx.emit('X1', 'task.cancelled', 'T1');
    expect(notes(ctx).map((turn) => turn.text)).toEqual(['Stopped.']);
    expect(ctx.view.result.current.state.pending).toEqual(['T2']);
  });

  it('says Still stopping… after the timeout and keeps waiting', async () => {
    const ctx = setup();
    await twoPending(ctx);
    await act(async () => ctx.view.result.current.cancel());
    act(() => {
      jest.advanceTimersByTime(STOP_TIMEOUT_MS);
    });
    expect(ctx.view.result.current.pending?.stop).toBe('still');
    expect(ctx.view.result.current.state.pending).toEqual(['T1', 'T2']);
  });

  it('sends now after stopping only the picked tasks', async () => {
    const ctx = setup();
    await twoPending(ctx);
    await act(async () => {
      await ctx.view.result.current.sendNow('third', undefined, () => ['T2']);
    });
    expect(ctx.cancelTasks).toHaveBeenCalledWith(['T2']);
    expect(ctx.postMessage).toHaveBeenCalledTimes(3);
  });

  it('keeps the task pending and shows the error when the cancel request fails', async () => {
    const ctx = setup(jest.fn().mockRejectedValue(new ApiError(500, 'unknown')));
    await twoPending(ctx);
    await act(async () => ctx.view.result.current.cancel());
    expect(ctx.view.result.current.pending?.stop).toBeUndefined();
    expect(ctx.view.result.current.state.pending).toEqual(['T1', 'T2']);
    const last = ctx.view.result.current.state.turns.at(-1);
    expect(last).toMatchObject({ role: 'error', text: `Error: ${STOP_FAILED_TEXT}` });
  });

  it('does nothing while the running task id is not known yet', async () => {
    const ctx = setup();
    await act(async () => undefined);
    act(() => ctx.view.result.current.send('first'));
    await act(async () => ctx.view.result.current.cancel());
    expect(ctx.cancelTasks).not.toHaveBeenCalled();
  });
});

describe('useChat Send now', () => {
  it('cancels every pending task, then posts the message', async () => {
    const ctx = setup();
    await twoPending(ctx);
    let sent: boolean | undefined;
    await act(async () => {
      sent = await ctx.view.result.current.sendNow('now');
    });
    expect(sent).toBe(true);
    expect(ctx.cancelTasks).toHaveBeenCalledWith(['T1', 'T2']);
    expect(ctx.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'now' }));
    ctx.emit('X1', 'task.cancelled', 'T1');
    ctx.emit('X2', 'task.cancelled', 'T2');
    expect(notes(ctx)).toHaveLength(2);
    const users = ctx.view.result.current.state.turns.filter((turn) => turn.role === 'user');
    expect(users.map((turn) => turn.text)).toEqual(['first', 'second', 'now']);
  });

  it('does not post when the cancel request fails', async () => {
    const ctx = setup(jest.fn().mockRejectedValue(new ApiError(404, 'not_found')));
    await twoPending(ctx);
    let sent: boolean | undefined;
    await act(async () => {
      sent = await ctx.view.result.current.sendNow('now');
    });
    expect(sent).toBe(false);
    expect(ctx.postMessage).toHaveBeenCalledTimes(2);
    expect(ctx.view.result.current.state.turns.at(-1)).toMatchObject({
      role: 'error',
      text: 'Error: That request no longer exists.',
    });
  });
});
