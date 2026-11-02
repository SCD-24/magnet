import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ComputerStatus, ComputerViewState } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { IDLE_POLLER, pollDelay, startStatusPoller, type StatusPoller } from './statusPoller';

export { pollDelay, WAKING_POLL_MS, RUNNING_POLL_MS, ERROR_POLL_MS } from './statusPoller';

/** Result of {@link useComputerStatus}. */
export interface ComputerStatusControl {
  /** Last status read for the agent; null until the first read succeeds. */
  status: ComputerStatus | null;
  /** True while the last read failed. */
  failed: boolean;
  /** True until the first read of this agent settles. */
  loading: boolean;
  /** Reads the status now and restarts the poll timer. */
  refresh: () => void;
  /** Shows a state at once (e.g. waking after the user asked for a wake) and polls on from it. */
  assume: (state: ComputerViewState) => void;
}

interface Held {
  agentId: string;
  status: ComputerStatus | null;
  failed: boolean;
  settled: boolean;
}

interface Options {
  api: ComputerApi;
  agentId: string;
  /** Poll only while true: the Computer tab is open. */
  enabled: boolean;
  onUnauthorized?: () => void;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

function assumed(prev: ComputerStatus | null, state: ComputerViewState): ComputerStatus {
  return { eta_seconds: 0, lock_version: 0, ...prev, state };
}

function assumedHeld(prev: Held, agentId: string, state: ComputerViewState): Held {
  return { agentId, failed: false, settled: true, status: assumed(prev.status, state) };
}

/** Runs a status poller while enabled, feeding its results into the held state. */
function usePoller(
  { api, agentId, enabled, onUnauthorized }: Options,
  setHeld: Dispatch<SetStateAction<Held>>,
): { current: StatusPoller } {
  const poller = useRef<StatusPoller>(IDLE_POLLER);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  useEffect(() => {
    if (!enabled) return undefined;
    const onStatus = (status: ComputerStatus): void =>
      setHeld({ agentId, status, failed: false, settled: true });
    const onError = (error: unknown): void => {
      if (isUnauthorized(error)) unauthorized.current?.();
      setHeld((prev) => ({ ...prev, agentId, failed: true, settled: true }));
    };
    const started = startStatusPoller({ api, agentId, onStatus, onError });
    poller.current = started;
    return () => {
      started.stop();
      poller.current = IDLE_POLLER;
    };
  }, [api, agentId, enabled, setHeld]);
  return poller;
}

/**
 * Status of an agent's computer with its polling rules: one read when the tab opens, then every
 * 3 s while waking, every 15 s while it runs and every 30 s while asleep or offline. Polling stops
 * while the document is hidden and resumes with a read when it is visible again. It never asks
 * for a view ticket, so reading the status never wakes the computer.
 * @param options - api, agent, whether to poll and the sign-out callback.
 * @returns the status and controls.
 */
export function useComputerStatus(options: Options): ComputerStatusControl {
  const { agentId } = options;
  const [held, setHeld] = useState<Held>({ agentId, status: null, failed: false, settled: false });
  const poller = usePoller(options, setHeld);
  const refresh = useCallback(() => poller.current.read(), [poller]);
  const assume = useCallback(
    (state: ComputerViewState) => {
      setHeld((prev) => assumedHeld(prev, agentId, state));
      poller.current.schedule(pollDelay(state));
    },
    [agentId, poller],
  );
  const current = held.agentId === agentId ? held : null;
  return {
    status: current?.status ?? null,
    failed: current?.failed ?? false,
    loading: !current?.settled,
    refresh,
    assume,
  };
}
