import { useEffect, useRef } from 'react';

/** Props of LiveView. */
export interface LiveViewProps {
  /** The element noVNC draws into (owned by useLiveView). */
  host: HTMLElement;
  /** Accessible name of the view. */
  label?: string;
}

/**
 * Frame that shows the live desktop. It adopts the shared host element, so the inline view and the
 * expanded viewer take turns showing the same connection. The view is view-only: it never sends input.
 * @param props - the host element and an optional label.
 * @returns the frame.
 */
export function LiveView({ host, label = 'Live view of the computer' }: LiveViewProps) {
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = frame.current;
    target?.appendChild(host);
    return () => {
      if (host.parentElement === target) target?.removeChild(host);
    };
  }, [host]);
  return (
    <div className="computer-frame" role="img" aria-label={`${label} (view only)`} ref={frame} />
  );
}
