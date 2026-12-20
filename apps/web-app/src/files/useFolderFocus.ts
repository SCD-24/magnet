import { useEffect, useRef } from 'react';

export function useFolderFocus(folder: string) {
  const ref = useRef<HTMLSpanElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current?.focus();
  }, [folder]);
  return ref;
}
