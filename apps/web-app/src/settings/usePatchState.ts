import { useCallback, useState } from 'react';

export function usePatchState<T>(initial: T): [T, (patch: Partial<T>) => void] {
  const [state, setState] = useState(initial);
  const patch = useCallback((change: Partial<T>) => setState((cur) => ({ ...cur, ...change })), []);
  return [state, patch];
}
