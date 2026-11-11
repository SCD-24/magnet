import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedComputerStatus } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedComputerApi } from '../computerApi';

/** The shared computer as last read and where loading stands. */
export interface SharedComputerState {
  phase: 'loading' | 'ready' | 'error';
  /** The last status read; null until the first read succeeds. */
  status: SharedComputerStatus | null;
  /** Reloads from scratch, e.g. after an error. */
  retry: () => void;
  /** Reads again while showing the last status, e.g. after a restart attempt. */
  refresh: () => void;
}

/**
 * Reads the user's shared computer (never wakes it) and keeps the last answer.
 * @param api - the user-level computer client.
 * @param onUnauthorized - called when the session has expired.
 * @returns the state and its reload actions.
 */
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
  return { phase, status, retry, refresh };
}
