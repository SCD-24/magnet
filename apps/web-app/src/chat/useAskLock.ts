import { useEffect, useRef, useState } from 'react';

export const STATUS_MIN_INTERVAL_MS = 2000;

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
