import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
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
  /** Flips input on the open connection without reconnecting. */
  setInteractive: (on: boolean) => void;
  /** Moves keyboard focus into the canvas. */
  focusCanvas: () => void;
}

function createHost(): HTMLElement {
  const element = document.createElement('div');
  element.className = 'computer-host';
  return element;
}

/**
 * Disconnects a hidden document after {@link HIDDEN_DISCONNECT_MS}, except while driving: the
 * server's idle timeout covers a user who walked away.
 */
function useHiddenDisconnect(idle: () => void, driving: boolean): void {
  useEffect(() => {
    if (driving) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = (): void => {
      clearTimeout(timer);
      if (document.hidden) timer = setTimeout(idle, HIDDEN_DISCONNECT_MS);
    };
    document.addEventListener('visibilitychange', onVisibility);
    onVisibility();
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [idle, driving]);
}

interface Disconnects {
  live: LiveSession;
  latest: RefObject<LiveViewOptions>;
  active: boolean;
  agentId: string;
  phase: LivePhase;
  state: LiveViewOptions['state'];
}

/** Ends the connection when the tab is left, the agent changes, the panel closes or the wake fails. */
function useDisconnects({ live, latest, active, agentId, phase, state }: Disconnects): void {
  // A wake ends if the computer reports offline while it is being woken.
  useEffect(() => live.checkOffline(phase, state), [live, phase, state]);
  // Leaving the Computer tab disconnects (after handing back while driving).
  useEffect(() => {
    if (active) return;
    latest.current?.beforeDisconnect?.();
    live.stop();
  }, [active, live, latest]);
  // A different agent, or the panel closing, disconnects.
  useEffect(
    () => () => {
      latest.current?.beforeDisconnect?.();
      live.stop();
    },
    [agentId, live, latest],
  );
}

/**
 * The single view-only noVNC session of the Computer tab. It disconnects by itself when the tab is
 * left, the agent changes, the component unmounts (panel closed) or the document stays hidden
 * for 60 s; see {@link LiveSession} for the connection itself.
 * @param options - access, agent, computer state, activity and callbacks.
 * @returns the phase, end reason, host element and watch/stop controls.
 */
export function useLiveView(options: LiveViewOptions): LiveViewControl {
  const { agentId, active, state, driving = false } = options;
  const [view, setView] = useState<View>(IDLE);
  const latest = useRef(options);
  latest.current = options;
  const host = useMemo(createHost, []);
  const live = useMemo(() => new LiveSession(host, () => latest.current, setView), [host]);

  useDisconnects({ live, latest, active, agentId, phase: view.phase, state });
  useHiddenDisconnect(live.idle, driving);

  return {
    phase: view.phase,
    end: view.end,
    host,
    watch: live.watch,
    stop: live.stop,
    setInteractive: live.setInteractive,
    focusCanvas: live.focusCanvas,
  };
}
