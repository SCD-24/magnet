import { useCallback, useState } from 'react';

/**
 * State object updated by shallow merge, with a stable updater.
 * @param initial - the starting state.
 * @returns the state and a patch function.
 */
export function usePatchState<T>(initial: T): [T, (patch: Partial<T>) => void] {
  const [state, setState] = useState(initial);
  const patch = useCallback((change: Partial<T>) => setState((cur) => ({ ...cur, ...change })), []);
  return [state, patch];
}
