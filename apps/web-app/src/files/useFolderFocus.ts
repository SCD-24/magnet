import { useEffect, useRef } from 'react';

/**
 * Ref for the breadcrumb's current folder; it takes focus whenever the folder changes (not on
 * mount), so keyboard users land in the new folder after pressing a folder button.
 * @param folder - the folder shown.
 * @returns the ref to put on the current crumb.
 */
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
