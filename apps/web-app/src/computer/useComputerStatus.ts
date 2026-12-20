import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ComputerStatus, ComputerViewState } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { ComputerApi } from '../computerApi';
import { IDLE_POLLER, pollDelay, startStatusPoller, type StatusPoller } from './statusPoller';

export { pollDelay, WAKING_POLL_MS, RUNNING_POLL_MS, ERROR_POLL_MS } from './statusPoller';

export interface ComputerStatusControl {
  status: ComputerStatus | null;
  failed: boolean;
  loading: boolean;
  refresh: () => void;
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
  enabled: boolean;
  onUnauthorized?: () => void;
}

function assumed(prev: ComputerStatus | null, state: ComputerViewState): ComputerStatus {
  return { eta_seconds: 0, lock_version: 0, ...prev, state };
}

function assumedHeld(prev: Held, agentId: string, state: ComputerViewState): Held {
  return { agentId, failed: false, settled: true, status: assumed(prev.status, state) };
}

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
