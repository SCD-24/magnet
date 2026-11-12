import { useEffect, useRef } from 'react';

/**
 * A ref that is true while the component is mounted and false once it unmounted, so async work
 * can drop results that arrive too late.
 * @returns the mounted ref.
 */
export function useMounted(): { current: boolean } {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
