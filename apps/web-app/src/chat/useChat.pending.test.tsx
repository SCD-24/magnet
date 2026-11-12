import { act, renderHook } from '@testing-library/react';
import { ApiError, type Agent, type Api } from '../api';
import type { StreamHandlers } from '../stream';
import { STALLED_AFTER_MS, STILL_WORKING_AFTER_MS, useChat } from './useChat';

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };

function setup(
  postMessage: jest.Mock = jest.fn().mockResolvedValue(undefined),
  listApprovals: jest.Mock = jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  room?: { id: string },
) {
  const handlers: { current?: StreamHandlers } = {};
  const api = {
    getThreadEvents: jest.fn(),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals,
    postMessage,
  } as unknown as Api;
  const deps = {
    agent: AGENT,
    api,
    stream: (h: StreamHandlers) => {
      handlers.current = h;
      return () => undefined;
    },
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized: jest.fn(),
    ...(room ? { room } : {}),
  };
  const view = renderHook(() => useChat(deps));
  const emit = (event: { id: string; type: string; payload: Record<string, unknown> }): void =>
    act(() => handlers.current?.onEvent(event));
  const alive = (taskId: unknown): void => act(() => handlers.current?.onAlive?.(taskId as string));
  return { view, emit, alive, postMessage };
}

const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: 'NEW' } };
const failed = (id: string, code = 'provider') => ({
  id,
  type: 'task.failed',
  payload: { taskId: 'T1', threadId: 'NEW', code, error: 'raw temporal text' },
});

async function sendAndSettle(view: ReturnType<typeof setup>['view'], text = 'hello') {
  await act(async () => undefined);
  act(() => view.result.current.send(text));
  await act(async () => undefined);
}

describe('useChat pending turn', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const advance = (ms: number): void => {
    act(() => {
      jest.advanceTimersByTime(ms);
    });
  };

  it('goes thinking, still working, stalled, counted from when the send returned', async () => {
    const { view } = setup();
    await sendAndSettle(view);
    expect(view.result.current.pending).toEqual({ phase: 'thinking', retryCount: 0 });
    advance(STILL_WORKING_AFTER_MS - 1);
    expect(view.result.current.pending?.phase).toBe('thinking');
    advance(1);
    expect(view.result.current.pending?.phase).toBe('still');
    advance(STALLED_AFTER_MS - STILL_WORKING_AFTER_MS - 1);
    expect(view.result.current.pending?.phase).toBe('still');
    advance(1);
    expect(view.result.current.pending?.phase).toBe('stalled');
  });

  it('does not run the clock while the send is still in flight', async () => {
    const { view } = setup(jest.fn(() => new Promise<void>(() => undefined)));
    await act(async () => undefined);
    act(() => view.result.current.send('hello'));
    advance(STALLED_AFTER_MS * 2);
    expect(view.result.current.pending?.phase).toBe('thinking');
  });

  it('resets the clock on every event of the turn', async () => {
    const { view, emit } = setup();
    await sendAndSettle(view);
    advance(STILL_WORKING_AFTER_MS);
    expect(view.result.current.pending?.phase).toBe('still');
    emit(created);
    expect(view.result.current.pending?.phase).toBe('thinking');
    advance(STILL_WORKING_AFTER_MS - 1);
    expect(view.result.current.pending?.phase).toBe('thinking');
    advance(1);
    expect(view.result.current.pending?.phase).toBe('still');
  });

  it('stops the clock once the task failed and shows the failure', async () => {
    const { view, emit } = setup();
    await sendAndSettle(view);
    emit(created);
    emit(failed('F1'));
    expect(view.result.current.pending).toBeUndefined();
    advance(STALLED_AFTER_MS * 2);
    expect(view.result.current.state.turns.at(-1)).toMatchObject({
      role: 'failure',
      code: 'provider',
    });
  });

  it('cancel stops locally, shows Stopped. and keeps the clock off', async () => {
    const { view, emit } = setup();
    await sendAndSettle(view);
    emit(created);
    act(() => view.result.current.cancel());
    expect(view.result.current.pending).toBeUndefined();
    expect(view.result.current.state.turns.at(-1)).toMatchObject({
      role: 'note',
      text: 'Stopped.',
    });
    advance(STALLED_AFTER_MS * 2);
    expect(view.result.current.state.working).toBe(false);
  });

  it('retry resends the same text once, even when clicked twice', async () => {
    const post = jest.fn().mockResolvedValue(undefined);
    const { view, emit } = setup(post);
    await sendAndSettle(view, 'do it');
    emit(created);
    emit(failed('F1'));
    const id = 'task-error-T1';
    act(() => {
      view.result.current.retry(id);
      view.result.current.retry(id);
    });
    await act(async () => undefined);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][0]).toEqual({ threadId: 'NEW', text: 'do it', targetAgentId: 'A1' });
    const turns = view.result.current.state.turns;
    expect(turns.filter((turn) => turn.role === 'user')).toHaveLength(1);
    expect(turns.some((turn) => turn.role === 'failure')).toBe(false);
    expect(view.result.current.pending?.phase).toBe('thinking');
    expect(view.result.current.pending?.retryCount).toBe(1);
  });

  it('brings the card back when the retry could not be sent', async () => {
    const post = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ApiError(500, 'unknown'));
    const { view, emit } = setup(post);
    await sendAndSettle(view);
    emit(created);
    emit(failed('F1'));
    act(() => view.result.current.retry('task-error-T1'));
    await act(async () => undefined);
    expect(view.result.current.state.turns.some((turn) => turn.role === 'failure')).toBe(true);
    expect(view.result.current.posting).toBe(false);
    expect(view.result.current.pending).toBeUndefined();
  });

  it('retrying a stalled turn sends the latest message again', async () => {
    const post = jest.fn().mockResolvedValue(undefined);
    const { view } = setup(post);
    await sendAndSettle(view, 'ping');
    advance(STILL_WORKING_AFTER_MS);
    advance(STALLED_AFTER_MS - STILL_WORKING_AFTER_MS);
    expect(view.result.current.pending?.phase).toBe('stalled');
    act(() => view.result.current.retry('stalled'));
    await act(async () => undefined);
    expect(post).toHaveBeenCalledTimes(2);
    expect(view.result.current.pending?.phase).toBe('thinking');
    expect(view.result.current.state.turns.filter((turn) => turn.role === 'user')).toHaveLength(1);
  });

  it('waits on the user while an approval is open, with the timers paused', async () => {
    const open = { approvals: [{ id: 'AP1', agentId: 'A1' }], nextAfter: null };
    const none = { approvals: [], nextAfter: null };
    const list = jest.fn().mockResolvedValue(none);
    const { view, emit } = setup(undefined, list);
    await sendAndSettle(view);
    emit(created);
    list.mockResolvedValue(open);
    emit({ id: 'AR1', type: 'approval.requested', payload: { threadId: 'NEW' } });
    await act(async () => undefined);
    expect(view.result.current.pending?.phase).toBe('waiting');
    advance(STALLED_AFTER_MS * 2);
    expect(view.result.current.state.phase).toBe('thinking');
    list.mockResolvedValue(none);
    emit({ id: 'AD1', type: 'approval.decided', payload: { threadId: 'NEW' } });
    await act(async () => undefined);
    expect(view.result.current.pending?.phase).toBe('thinking');
    advance(STILL_WORKING_AFTER_MS);
    expect(view.result.current.pending?.phase).toBe('still');
  });

  describe('alive frames', () => {
    const room = { id: 'R1' };
    const ALIVE_EVERY_MS = 20_000;
    const FIVE_MINUTES_MS = 300_000;
    const owned = (taskId: string, agentId: string) => ({
      id: `C-${taskId}`,
      type: 'task.created',
      payload: { taskId, threadId: room.id, ownerAgentId: agentId },
    });
    const advanceToStalled = (): void => {
      advance(STILL_WORKING_AFTER_MS);
      advance(STALLED_AFTER_MS - STILL_WORKING_AFTER_MS);
    };

    it('keeps a pending 1:1 turn out of stalled while frames arrive, and stalls 60s after', async () => {
      const { view, emit, alive } = setup();
      await sendAndSettle(view);
      emit(created);
      for (let elapsed = 0; elapsed < FIVE_MINUTES_MS; elapsed += ALIVE_EVERY_MS) {
        advance(ALIVE_EVERY_MS);
        alive('T1');
        expect(view.result.current.pending?.phase).not.toBe('stalled');
      }
      advanceToStalled();
      expect(view.result.current.pending?.phase).toBe('stalled');
    });

    it('revives a stalled 1:1 turn and ignores a task that is not pending', async () => {
      const { view, emit, alive } = setup();
      await sendAndSettle(view);
      emit(created);
      advanceToStalled();
      alive('OTHER');
      expect(view.result.current.pending?.phase).toBe('stalled');
      alive('T1');
      expect(view.result.current.pending?.phase).toBe('thinking');
    });

    it('keeps each room task on its own clock and revives a stalled one', async () => {
      const { view, emit, alive } = setup(undefined, undefined, room);
      await sendAndSettle(view);
      emit(owned('T1', 'A1'));
      emit(owned('T2', 'A2'));
      for (let elapsed = 0; elapsed < FIVE_MINUTES_MS; elapsed += ALIVE_EVERY_MS) {
        advance(ALIVE_EVERY_MS);
        alive('T1');
      }
      const { taskPhase } = view.result.current.state;
      expect(taskPhase['T1']).toBe('thinking');
      expect(taskPhase['T2']).toBe('stalled');
      alive('T2');
      expect(view.result.current.state.taskPhase['T2']).toBe('thinking');
      advanceToStalled();
      expect(view.result.current.state.taskPhase['T1']).toBe('stalled');
    });

    /** A sub-agent's child task: same agent, its own private thread (the spawn request id). */
    const subAgentCreated = {
      id: 'C-SUB1',
      type: 'task.created',
      payload: { taskId: 'SUB1', threadId: 'REQ1', ownerAgentId: 'A1' },
    };
    const subAgentTool = (id: string) => ({
      id,
      type: 'tool.started',
      payload: { taskId: 'SUB1', requestId: id, toolRef: 'shell', action: 'run' },
    });

    // The sub-agent's own events and frames name its child task and private thread, so they are
    // not this chat's; the stream repeats each of its alive frames for the waiting parent task.
    it('keeps a parent waiting on a live sub-agent out of stalled by the frames sent for it', async () => {
      const { view, emit, alive } = setup();
      await sendAndSettle(view);
      emit(created);
      emit(subAgentCreated);
      for (let elapsed = 0; elapsed < FIVE_MINUTES_MS; elapsed += ALIVE_EVERY_MS) {
        advance(ALIVE_EVERY_MS);
        emit(subAgentTool(`TS-${String(elapsed)}`));
        alive('SUB1');
        alive('T1');
        expect(view.result.current.pending?.phase).not.toBe('stalled');
      }
      expect(view.result.current.state.pending).toEqual(['T1']);
      expect(view.result.current.state.turns.map((turn) => turn.role)).toEqual(['user']);
    });

    it('stalls the waiting parent once its sub-agent stops being alive', async () => {
      const { view, emit, alive } = setup();
      await sendAndSettle(view);
      emit(created);
      emit(subAgentCreated);
      advance(ALIVE_EVERY_MS);
      alive('SUB1');
      alive('T1');
      advanceToStalled();
      expect(view.result.current.pending?.phase).toBe('stalled');
    });

    const aliveForFiveMinutes = (alive: (taskId: unknown) => void, taskId: string): void => {
      for (let elapsed = 0; elapsed < FIVE_MINUTES_MS; elapsed += ALIVE_EVERY_MS) {
        advance(ALIVE_EVERY_MS);
        alive(taskId);
      }
    };
    const approvalList = (taskId: string, open: boolean) => ({
      approvals: open ? [{ id: 'AP1', agentId: 'A1', taskId }] : [],
      nextAfter: null,
    });
    const toggleApproval = async (
      list: jest.Mock,
      emit: ReturnType<typeof setup>['emit'],
      change: { threadId: string; taskId: string; open: boolean },
    ): Promise<void> => {
      list.mockResolvedValue(approvalList(change.taskId, change.open));
      const type = change.open ? 'approval.requested' : 'approval.decided';
      emit({ id: `AP-${type}`, type, payload: { threadId: change.threadId } });
      await act(async () => undefined);
    };

    it('keeps a 1:1 turn waiting on its approval while frames arrive, then runs the clock', async () => {
      const list = jest.fn().mockResolvedValue(approvalList('T1', false));
      const { view, emit, alive } = setup(undefined, list);
      await sendAndSettle(view);
      emit(created);
      await toggleApproval(list, emit, { threadId: 'NEW', taskId: 'T1', open: true });
      aliveForFiveMinutes(alive, 'T1');
      advanceToStalled();
      expect(view.result.current.pending?.phase).toBe('waiting');
      expect(view.result.current.state.phase).toBe('thinking');
      expect(view.result.current.approvals.state.approvals).toHaveLength(1);
      await toggleApproval(list, emit, { threadId: 'NEW', taskId: 'T1', open: false });
      expect(view.result.current.pending?.phase).toBe('thinking');
      advanceToStalled();
      expect(view.result.current.pending?.phase).toBe('stalled');
    });

    it('keeps a room task waiting on its approval while frames arrive, then runs its clock', async () => {
      const list = jest.fn().mockResolvedValue(approvalList('T1', false));
      const { view, emit, alive } = setup(undefined, list, room);
      await sendAndSettle(view);
      emit(owned('T1', 'A1'));
      emit(owned('T2', 'A2'));
      await toggleApproval(list, emit, { threadId: room.id, taskId: 'T1', open: true });
      aliveForFiveMinutes(alive, 'T1');
      advanceToStalled();
      expect(view.result.current.state.taskPhase['T1']).toBe('thinking');
      expect(view.result.current.state.taskPhase['T2']).toBe('stalled');
      expect(view.result.current.approvals.state.approvals).toHaveLength(1);
      await toggleApproval(list, emit, { threadId: room.id, taskId: 'T1', open: false });
      advanceToStalled();
      expect(view.result.current.state.taskPhase['T1']).toBe('stalled');
    });

    it('adds no turn and leaves the seen ids alone', async () => {
      const { view, emit, alive } = setup(undefined, undefined, room);
      await sendAndSettle(view);
      emit(owned('T1', 'A1'));
      const { turns, seen } = view.result.current.state;
      alive('T1');
      alive('NOPE');
      expect(view.result.current.state.turns).toEqual(turns);
      expect(view.result.current.state.seen).toEqual(seen);
    });
  });
});
