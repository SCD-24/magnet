import { useEffect, useRef, useState } from 'react';

/** The server reads a task's status at most once per this long (mirrors the platform-api limit). */
export const STATUS_MIN_INTERVAL_MS = 2000;

/** True for `ms` after `start()`; `active` is the same fact as a ref, readable inside handlers. */
function useCooldown(ms: number) {
  const [cooling, setCooling] = useState(false);
  const active = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const start = () => {
    active.current = true;
    setCooling(true);
    setTimeout(() => {
      active.current = false;
      if (alive.current) setCooling(false);
    }, ms);
  };
  return { cooling, active, alive, start };
}

/**
 * The lock on asking: held while a read is in flight and for STATUS_MIN_INTERVAL_MS after it
 * starts, so the page cannot provoke the server's own limit.
 * @returns the busy and locked flags, `begin` (takes the lock, false when held) and `end`
 * (releases the in-flight part, false when the component is gone).
 */
export function useAskLock() {
  const [checking, setChecking] = useState(false);
  const inFlight = useRef(false);
  const cool = useCooldown(STATUS_MIN_INTERVAL_MS);
  const begin = (): boolean => {
    if (inFlight.current || cool.active.current) return false;
    inFlight.current = true;
    setChecking(true);
    cool.start();
    return true;
  };
  const end = (): boolean => {
    inFlight.current = false;
    if (cool.alive.current) setChecking(false);
    return cool.alive.current;
  };
  return { checking, locked: checking || cool.cooling, begin, end };
}
