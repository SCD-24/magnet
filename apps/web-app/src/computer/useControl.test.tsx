import { act, renderHook } from '@testing-library/react';
import type { ComputerControlResponse, ComputerStatus } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import type { StreamHandlers } from '../stream';
import { CONTROL_ERRORS, MESSAGE_MS, useControl } from './useControl';

function status(
  state: ComputerStatus['state'],
  version: number,
  requested = false,
): ComputerStatus {
  return { state, eta_seconds: 0, lock_version: version, control_requested: requested };
}

function lock(
  holder: 'agent' | 'user',
  version: number,
  extra: Partial<ComputerControlResponse> = {},
): ComputerControlResponse {
  return { lock: holder, lock_version: version, control_requested: false, expires_at: 0, ...extra };
}

function setup(
  initial: ComputerStatus | null = status('agent', 1),
  viewerId?: () => string | undefined,
) {
  const setControl = jest.fn<Promise<ComputerControlResponse>, [string, unknown]>();
  const api = { setControl } as unknown as ComputerApi;
  const refresh = jest.fn();
  let handlers: StreamHandlers | undefined;
  const stream = jest.fn((given: StreamHandlers) => {
    handlers = given;
    return jest.fn();
  });
  const onUnauthorized = jest.fn();
  const hook = renderHook(
    ({ polled }) =>
      useControl({
        api,
        agentId: 'a1',
        status: polled,
        stream,
        enabled: true,
        viewerId,
        refresh,
        onUnauthorized,
      }),
    { initialProps: { polled: initial } },
  );
  const emit = (payload: Record<string, unknown>): void =>
    act(() => {
      handlers?.onEvent({ id: 'e', type: 'computer.control_changed', payload });
    });
  return { ...hook, setControl, refresh, onUnauthorized, emit, handlers: () => handlers };
}

const event = (to: string, version: number, extra: Record<string, unknown> = {}) => ({
  agent_id: 'a1',
  from: 'agent',
  to,
  version,
  reason: 'take_over',
  ...extra,
});

describe('takeOver', () => {
  it('sends the version it saw, adopts the response and starts driving', async () => {
    const { result, setControl } = setup();
    setControl.mockResolvedValue(lock('user', 2, { expires_at: 900 }));
    let done = false;
    await act(async () => {
      done = await result.current.takeOver();
    });
    expect(done).toBe(true);
    expect(setControl).toHaveBeenCalledWith('a1', { action: 'take_over', lock_version: 1 });
    expect(result.current.driving).toBe(true);
    expect(result.current.status).toMatchObject({ state: 'user', lock_version: 2 });
    expect(result.current.error).toBeNull();
  });

  it('names the viewer of the open stream so only that tab gets input, and not on hand back', async () => {
    const { result, setControl } = setup(status('agent', 1), () => 'V1');
    setControl.mockResolvedValue(lock('user', 2, { expires_at: 900 }));
    await act(async () => {
      await result.current.takeOver();
    });
    expect(setControl).toHaveBeenLastCalledWith('a1', {
      action: 'take_over',
      lock_version: 1,
      viewer_id: 'V1',
    });
    setControl.mockResolvedValue(lock('agent', 3));
    await act(async () => {
      await result.current.handBack();
    });
    expect(setControl).toHaveBeenLastCalledWith('a1', { action: 'hand_back', lock_version: 2 });
  });

  it('adopts the current lock of a 409 lock_conflict and says control changed', async () => {
    const { result, setControl } = setup();
    setControl.mockRejectedValue(
      new ApiError(409, 'conflict', 'lock_conflict', {
        code: 'lock_conflict',
        current: lock('agent', 4, { control_requested: true }),
      }),
    );
    await act(async () => {
      expect(await result.current.takeOver()).toBe(false);
    });
    expect(result.current.driving).toBe(false);
    expect(result.current.requested).toBe(true);
    expect(result.current.status).toMatchObject({ lock_version: 4, control_requested: true });
    expect(result.current.error).toBe(CONTROL_ERRORS.conflict);
  });

  it('refreshes silently on lock_state, says unavailable on 503 and offers a retry on other failures', async () => {
    const { result, setControl, refresh } = setup();
    setControl.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'lock_state', { code: 'lock_state' }),
    );
    await act(async () => {
      await result.current.takeOver();
    });
    expect(result.current.error).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    setControl.mockRejectedValueOnce(
      new ApiError(503, 'unknown', 'computer_unavailable', { code: 'computer_unavailable' }),
    );
    await act(async () => {
      await result.current.takeOver();
    });
    expect(result.current.error).toBe(CONTROL_ERRORS.unavailable);
    expect(result.current.failed).toBeNull();
    setControl.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    await act(async () => {
      await result.current.takeOver();
    });
    expect(result.current.error).toBe(CONTROL_ERRORS.takeOver);
    expect(result.current.failed).toBe('take_over');
    act(() => result.current.clearError());
    expect(result.current.error).toBeNull();
  });

  it('refreshes when a conflict carries no current lock and clears the message after 4 s', async () => {
    jest.useFakeTimers();
    try {
      const { result, setControl, refresh } = setup();
      setControl.mockRejectedValueOnce(
        new ApiError(409, 'conflict', 'lock_conflict', { code: 'lock_conflict' }),
      );
      await act(async () => {
        await result.current.takeOver();
      });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(result.current.error).toBe(CONTROL_ERRORS.conflict);
      act(() => {
        jest.advanceTimersByTime(MESSAGE_MS);
      });
      expect(result.current.error).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('signs out on an unauthorized request', async () => {
    const { result, setControl, onUnauthorized } = setup();
    setControl.mockRejectedValue(new ApiError(401, 'unauthorized'));
    await act(async () => {
      await result.current.takeOver();
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('handBack and release', () => {
  it('hands back and stops driving', async () => {
    const { result, setControl } = setup();
    setControl.mockResolvedValueOnce(lock('user', 2));
    await act(async () => {
      await result.current.takeOver();
    });
    setControl.mockResolvedValueOnce(lock('agent', 3));
    await act(async () => {
      expect(await result.current.handBack()).toBe(true);
    });
    expect(setControl).toHaveBeenLastCalledWith('a1', { action: 'hand_back', lock_version: 2 });
    expect(result.current.driving).toBe(false);
    expect(result.current.status?.state).toBe('agent');
  });

  it('release hands back without waiting and does nothing when the agent holds the lock', async () => {
    const { result, setControl } = setup();
    act(() => result.current.release());
    expect(setControl).not.toHaveBeenCalled();
    setControl.mockResolvedValueOnce(lock('user', 2));
    await act(async () => {
      await result.current.takeOver();
    });
    setControl.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    act(() => result.current.release());
    expect(setControl).toHaveBeenLastCalledWith('a1', { action: 'hand_back', lock_version: 2 });
    expect(result.current.driving).toBe(false);
  });
});

describe('stream events', () => {
  it('follows this agent, ignores other agents and older versions', () => {
    const { result, emit } = setup();
    emit(event('user', 3));
    expect(result.current.heldElsewhere).toBe(true);
    expect(result.current.status).toMatchObject({ state: 'user', lock_version: 3 });
    emit(event('agent', 9, { agent_id: 'other' }));
    emit(event('agent', 2));
    expect(result.current.status).toMatchObject({ state: 'user', lock_version: 3 });
    emit(event('agent', 4, { reason: 'hand_back' }));
    expect(result.current.heldElsewhere).toBe(false);
    expect(result.current.status?.state).toBe('agent');
  });

  it('shows a request and treats a viewer-gone grace as the user holding', () => {
    const { result, emit } = setup();
    emit(event('requested', 2, { reason: 'request' }));
    expect(result.current.requested).toBe(true);
    emit(event('handoff_pending', 3, { reason: 'viewer_gone' }));
    expect(result.current.requested).toBe(false);
    expect(result.current.heldElsewhere).toBe(true);
  });

  it('keeps the countdown of an idle warning, which carries the version of its hold', () => {
    const { result, emit } = setup();
    emit(event('user', 3, { expires_at: 1000 }));
    emit(event('user', 3, { reason: 'idle_warning', expires_at: 1030 }));
    expect(result.current.warningUntil).toBe(1030 * 1000);
    act(() => result.current.dismissWarning());
    expect(result.current.warningUntil).toBe(0);
    emit(event('user', 3, { reason: 'idle_warning', expires_at: 1060 }));
    expect(result.current.warningUntil).toBe(1060 * 1000);
    emit(event('agent', 4, { reason: 'idle_timeout' }));
    expect(result.current.warningUntil).toBe(0);
  });

  it('ignores a warning once the agent holds the lock', () => {
    const { result, emit } = setup();
    emit(event('user', 3));
    emit(event('user', 3, { reason: 'idle_warning', expires_at: 1030 }));
    expect(result.current.warningUntil).toBe(1030 * 1000);
    emit(event('agent', 4, { reason: 'hand_back' }));
    emit(event('user', 4, { reason: 'idle_warning', expires_at: 1090 }));
    expect(result.current.warningUntil).toBe(0);
  });

  it('stops driving when the lock goes back to the agent', async () => {
    const { result, setControl, emit } = setup();
    setControl.mockResolvedValueOnce(lock('user', 2));
    await act(async () => {
      await result.current.takeOver();
    });
    expect(result.current.driving).toBe(true);
    emit(event('agent', 3, { reason: 'idle_timeout' }));
    expect(result.current.driving).toBe(false);
    emit(event('user', 4));
    expect(result.current.driving).toBe(false);
    expect(result.current.heldElsewhere).toBe(true);
  });

  it('re-reads the status after a reconnect or resync and signs out on an auth close', () => {
    const { handlers, refresh, onUnauthorized } = setup();
    act(() => handlers()?.onReconnect());
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => handlers()?.onAuthError());
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('status reads', () => {
  it('ignores a stale read and takes a newer one', () => {
    const { result, rerender, emit } = setup(status('agent', 1));
    emit(event('user', 5));
    rerender({ polled: status('agent', 2) });
    expect(result.current.status).toMatchObject({ state: 'user', lock_version: 5 });
    rerender({ polled: status('agent', 7, true) });
    expect(result.current.requested).toBe(true);
    expect(result.current.status).toMatchObject({ state: 'agent', lock_version: 7 });
  });

  it('control here hands back then takes over with the version it got back', async () => {
    const { result, rerender, setControl } = setup(status('agent', 1));
    rerender({ polled: status('user', 2) });
    expect(result.current.heldElsewhere).toBe(true);
    setControl.mockResolvedValueOnce(lock('agent', 3));
    setControl.mockResolvedValueOnce(lock('user', 4));
    let done = false;
    await act(async () => {
      done = await result.current.controlHere();
    });
    expect(done).toBe(true);
    expect(setControl.mock.calls).toEqual([
      ['a1', { action: 'hand_back', lock_version: 2 }],
      ['a1', { action: 'take_over', lock_version: 3 }],
    ]);
    expect(result.current.driving).toBe(true);
    expect(result.current.notice).toBeNull();
  });

  it('keeps input off and offers a retry when handing back fails', async () => {
    const { result, setControl } = setup();
    setControl.mockResolvedValueOnce(lock('user', 2));
    await act(async () => {
      await result.current.takeOver();
    });
    setControl.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await act(async () => {
      expect(await result.current.handBack()).toBe(false);
    });
    expect(result.current.driving).toBe(false);
    expect(result.current.heldElsewhere).toBe(true);
    expect(result.current.error).toBe(CONTROL_ERRORS.handBack);
    expect(result.current.failed).toBe('hand_back');
  });

  it('says why control returned, and that the user handed it back', async () => {
    const { result, setControl, emit } = setup();
    setControl.mockResolvedValueOnce(lock('user', 2));
    await act(async () => {
      await result.current.takeOver();
    });
    emit(event('agent', 3, { reason: 'idle_timeout' }));
    expect(result.current.notice).toEqual({ kind: 'returned', idle: true });
    setControl.mockResolvedValueOnce(lock('user', 4));
    await act(async () => {
      await result.current.takeOver();
    });
    expect(result.current.notice).toBeNull();
    setControl.mockResolvedValueOnce(lock('agent', 5));
    await act(async () => {
      await result.current.handBack();
    });
    expect(result.current.notice).toEqual({ kind: 'handed_back', idle: false });
  });

  it('does not follow the stream while disabled', () => {
    const stream = jest.fn(() => jest.fn());
    renderHook(() =>
      useControl({
        api: {} as ComputerApi,
        agentId: 'a1',
        status: null,
        stream,
        enabled: false,
        refresh: jest.fn(),
      }),
    );
    expect(stream).not.toHaveBeenCalled();
  });
});
