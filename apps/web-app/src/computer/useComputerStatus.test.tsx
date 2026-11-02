import { act, renderHook } from '@testing-library/react';
import type { ComputerStatus } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { SLEEP_POLL_MS } from './statusPoller';
import {
  ERROR_POLL_MS,
  RUNNING_POLL_MS,
  WAKING_POLL_MS,
  pollDelay,
  useComputerStatus,
} from './useComputerStatus';

function status(state: ComputerStatus['state']): ComputerStatus {
  return { state, eta_seconds: 0, lock_version: 0 };
}

function fakeApi(...results: (ComputerStatus | Error)[]) {
  const getComputerStatus = jest.fn(async () => {
    const next = results.length > 1 ? results.shift() : results[0];
    if (next instanceof Error) throw next;
    return next as ComputerStatus;
  });
  const createViewTicket = jest.fn();
  return {
    api: { getComputerStatus, createViewTicket, setControl: jest.fn() } as unknown as ComputerApi,
    getComputerStatus,
    createViewTicket,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('pollDelay', () => {
  it('polls waking fast, running slowly and asleep or offline every 30 s', () => {
    expect(pollDelay('waking')).toBe(WAKING_POLL_MS);
    expect(pollDelay('agent')).toBe(RUNNING_POLL_MS);
    expect(pollDelay('user')).toBe(RUNNING_POLL_MS);
    expect(pollDelay('asleep')).toBe(SLEEP_POLL_MS);
    expect(pollDelay('offline')).toBe(SLEEP_POLL_MS);
  });
});

describe('useComputerStatus', () => {
  it('reads asleep every 30 s and never asks for a ticket', async () => {
    const { api, getComputerStatus, createViewTicket } = fakeApi(status('asleep'));
    const { result } = renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    expect(result.current.loading).toBe(true);
    await flush();
    expect(result.current.status?.state).toBe('asleep');
    expect(result.current.loading).toBe(false);
    for (let read = 2; read <= 3; read += 1) {
      await act(async () => {
        jest.advanceTimersByTime(SLEEP_POLL_MS);
      });
      expect(getComputerStatus).toHaveBeenCalledTimes(read);
    }
    expect(createViewTicket).not.toHaveBeenCalled();
  });

  it('shows an agent wake from asleep on the next 30 s read, without a reload', async () => {
    const { api, getComputerStatus, createViewTicket } = fakeApi(status('asleep'), status('agent'));
    const { result } = renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    await flush();
    expect(result.current.status?.state).toBe('asleep');
    await act(async () => {
      jest.advanceTimersByTime(SLEEP_POLL_MS);
    });
    expect(result.current.status?.state).toBe('agent');
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
    expect(createViewTicket).not.toHaveBeenCalled();
  });

  it('does not read a sleeping computer while the document is hidden', async () => {
    const { api, getComputerStatus } = fakeApi(status('asleep'));
    renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    await flush();
    const hidden = jest.spyOn(document, 'hidden', 'get');
    hidden.mockReturnValue(true);
    await act(async () => {
      jest.advanceTimersByTime(SLEEP_POLL_MS * 2);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
  });

  it('polls every 3 s while waking and every 15 s once running', async () => {
    const { api, getComputerStatus } = fakeApi(status('waking'), status('agent'));
    renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    await flush();
    await act(async () => {
      jest.advanceTimersByTime(WAKING_POLL_MS);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
    await act(async () => {
      jest.advanceTimersByTime(RUNNING_POLL_MS);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(3);
  });

  it('does not read while disabled and stops polling when disabled', async () => {
    const { api, getComputerStatus } = fakeApi(status('agent'));
    const { rerender } = renderHook(
      ({ enabled }) => useComputerStatus({ api, agentId: 'a', enabled }),
      { initialProps: { enabled: false } },
    );
    await flush();
    expect(getComputerStatus).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await flush();
    expect(getComputerStatus).toHaveBeenCalledTimes(1);
    rerender({ enabled: false });
    await act(async () => {
      jest.advanceTimersByTime(RUNNING_POLL_MS * 2);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(1);
  });

  it('pauses while the document is hidden and reads again when it is visible', async () => {
    const { api, getComputerStatus } = fakeApi(status('agent'));
    renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    await flush();
    const hidden = jest.spyOn(document, 'hidden', 'get');
    hidden.mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      jest.advanceTimersByTime(RUNNING_POLL_MS * 2);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush();
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
    hidden.mockRestore();
  });

  it('flags a failed read, retries and recovers', async () => {
    const { api, getComputerStatus } = fakeApi(new ApiError(503, 'unknown'), status('asleep'));
    const { result } = renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    await flush();
    expect(result.current.failed).toBe(true);
    expect(result.current.status).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(ERROR_POLL_MS);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
    expect(result.current.failed).toBe(false);
    expect(result.current.status?.state).toBe('asleep');
  });

  it('signs out on an unauthorized read', async () => {
    const { api } = fakeApi(new ApiError(401, 'unauthorized'));
    const onUnauthorized = jest.fn();
    renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true, onUnauthorized }));
    await flush();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('assume shows a state at once and starts polling from it', async () => {
    const { api, getComputerStatus } = fakeApi(status('asleep'));
    const { result } = renderHook(() => useComputerStatus({ api, agentId: 'a', enabled: true }));
    await flush();
    act(() => result.current.assume('waking'));
    expect(result.current.status?.state).toBe('waking');
    await act(async () => {
      jest.advanceTimersByTime(WAKING_POLL_MS);
    });
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
  });

  it('starts over for another agent', async () => {
    const { api, getComputerStatus } = fakeApi(status('agent'));
    const { result, rerender } = renderHook(
      ({ agentId }) => useComputerStatus({ api, agentId, enabled: true }),
      { initialProps: { agentId: 'a' } },
    );
    await flush();
    rerender({ agentId: 'b' });
    expect(result.current.status).toBeNull();
    expect(result.current.loading).toBe(true);
    await flush();
    expect(getComputerStatus).toHaveBeenLastCalledWith('b');
  });
});
