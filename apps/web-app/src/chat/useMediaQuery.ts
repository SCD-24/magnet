import { useEffect, useState } from 'react';

function read(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false;
}

/**
 * Whether a CSS media query currently matches; follows changes. False where matchMedia is missing.
 * @param query - the media query.
 * @returns true while the query matches.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => read(query));
  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return undefined;
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}
