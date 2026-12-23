import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedComputerStatus } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedComputerApi } from '../computerApi';

const POLL_MS = 3000;

export interface SharedComputerState {
  phase: 'loading' | 'ready' | 'error';
  status: SharedComputerStatus | null;
  retry: () => void;
  refresh: () => void;
}

export function useSharedComputer(
  api: SharedComputerApi,
  onUnauthorized: () => void,
): SharedComputerState {
  const [phase, setPhase] = useState<SharedComputerState['phase']>('loading');
  const [status, setStatus] = useState<SharedComputerStatus | null>(null);
  const expired = useRef(onUnauthorized);
  expired.current = onUnauthorized;
  const refresh = useCallback(() => {
    const failed = (error: unknown): void => {
      if (isUnauthorized(error)) expired.current();
      else setPhase((now) => (now === 'ready' ? now : 'error'));
    };
    api.getSharedComputer().then((next) => {
      setStatus(next);
      setPhase('ready');
    }, failed);
  }, [api]);
  const retry = useCallback(() => {
    setPhase('loading');
    refresh();
  }, [refresh]);
  useEffect(retry, [retry]);
  const waking = Boolean(status?.exists && status.state === 'STARTING');
  useEffect(() => {
    if (!waking) return undefined;
    const id = window.setInterval(refresh, POLL_MS);
    return () => window.clearInterval(id);
  }, [waking, refresh]);
  return { phase, status, retry, refresh };
}
