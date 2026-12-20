import { useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';

export interface Load<T> {
  data: T | null;
  failed: boolean;
  retry: () => void;
}

interface State<T> {
  data: T | null;
  failed: boolean;
}

export function useLoad<T>(
  load: () => Promise<T>,
  key: string,
  onUnauthorized: () => void,
): Load<T> {
  const [state, setState] = useState<State<T> & { key: string }>({
    key,
    data: null,
    failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef({ load, onUnauthorized });
  latest.current = { load, onUnauthorized };
  useEffect(() => runLoad(latest, key, setState), [key, attempt]);
  const current = state.key === key ? state : { data: null, failed: false };
  const retry = () => {
    setState((cur) => (cur.key === key ? { ...cur, failed: false } : cur));
    setAttempt((n) => n + 1);
  };
  return { data: current.data, failed: current.failed, retry };
}

type Latest<T> = { current: { load: () => Promise<T>; onUnauthorized: () => void } };

function runLoad<T>(
  latest: Latest<T>,
  key: string,
  setState: (update: (cur: State<T> & { key: string }) => State<T> & { key: string }) => void,
): () => void {
  let live = true;
  new Promise<T>((resolve) => resolve(latest.current.load()))
    .then((data) => live && setState(() => ({ key, data, failed: false })))
    .catch((error: unknown) => {
      if (!live) return;
      if (isUnauthorized(error)) latest.current.onUnauthorized();
      setState((cur) => ({ key, data: cur.key === key ? cur.data : null, failed: true }));
    });
  return () => {
    live = false;
  };
}
