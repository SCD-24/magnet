import { useEffect, useMemo, useRef, useState } from 'react';
import {
  HIDDEN_DISCONNECT_MS,
  IDLE,
  LiveSession,
  type LiveEnd,
  type LivePhase,
  type LiveViewOptions,
  type View,
} from './liveSession';

export { HIDDEN_DISCONNECT_MS, WAKE_TIMEOUT_MS } from './liveSession';
export type { LiveEnd, LivePhase, LiveViewOptions } from './liveSession';

/** Result of {@link useLiveView}. */
export interface LiveViewControl {
  phase: LivePhase;
  /** Why the view ended; set while `phase` is `ended`. */
  end: LiveEnd | undefined;
  /** The element noVNC draws into; mount it in one container at a time. */
  host: HTMLElement;
  /** Wakes the computer when needed and opens the view-only stream. */
  watch: () => void;
  /** Closes the stream and returns to idle. */
  stop: () => void;
}

function createHost(): HTMLElement {
  const element = document.createElement('div');
  element.className = 'computer-host';
  return element;
}

/** Disconnects a hidden document after {@link HIDDEN_DISCONNECT_MS}. */
function useHiddenDisconnect(idle: () => void): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = (): void => {
      clearTimeout(timer);
      if (document.hidden) timer = setTimeout(idle, HIDDEN_DISCONNECT_MS);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [idle]);
}

/**
 * The single view-only noVNC session of the Computer tab. It disconnects by itself when the tab is
 * left, the agent changes, the component unmounts (panel closed) or the document stays hidden
 * for 60 s; see {@link LiveSession} for the connection itself.
 * @param options - access, agent, computer state, activity and callbacks.
 * @returns the phase, end reason, host element and watch/stop controls.
 */
export function useLiveView(options: LiveViewOptions): LiveViewControl {
  const { agentId, active, state } = options;
  const [view, setView] = useState<View>(IDLE);
  const latest = useRef(options);
  latest.current = options;
  const host = useMemo(createHost, []);
  const live = useMemo(() => new LiveSession(host, () => latest.current, setView), [host]);

  // A wake ends if the computer reports offline while it is being woken.
  useEffect(() => live.checkOffline(view.phase, state), [live, view.phase, state]);
  // Leaving the Computer tab disconnects.
  useEffect(() => {
    if (!active) live.stop();
  }, [active, live]);
  // A different agent, or the panel closing, disconnects.
  useEffect(() => live.stop, [agentId, live]);
  useHiddenDisconnect(live.idle);

  return { phase: view.phase, end: view.end, host, watch: live.watch, stop: live.stop };
}
