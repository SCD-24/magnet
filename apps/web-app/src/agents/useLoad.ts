import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';

/** What {@link useLoad} returns: the last result, whether the load failed, and a retry. */
export interface Load<T> {
  data: T | null;
  failed: boolean;
  /** Loads again, keeping the shown data until the new result arrives. */
  retry: () => void;
}

interface State<T> {
  data: T | null;
  failed: boolean;
}

/**
 * Loads a value on mount and whenever `key` changes (a changed key drops the old data). A failure
 * is reported in `failed` instead of thrown, so one failing card never breaks its panel; only an
 * unauthorized reply calls `onUnauthorized`.
 * @param load - fetches the value.
 * @param key - identity of what is loaded; a new key reloads.
 * @param onUnauthorized - called when the session ended.
 * @returns the data, the failed flag and a retry.
 */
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

/** Starts one load; the returned cleanup discards its result if the effect is replaced. */
function runLoad<T>(
  latest: Latest<T>,
  key: string,
  setState: (update: (cur: State<T> & { key: string }) => State<T> & { key: string }) => void,
  // setState accepts a plain value too; only the updater form is used here.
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

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}
