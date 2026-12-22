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

export interface LiveViewControl {
  phase: LivePhase;
  end: LiveEnd | undefined;
  host: HTMLElement;
  watch: () => void;
  stop: () => void;
  setInteractive: (on: boolean) => void;
  setExpanded: (on: boolean) => void;
  focusCanvas: () => void;
}

function createHost(): HTMLElement {
  const element = document.createElement('div');
  element.className = 'computer-host';
  return element;
}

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

function useDisconnects({ live, latest, active, agentId, phase, state }: Disconnects): void {
  useEffect(() => live.checkOffline(phase, state), [live, phase, state]);
  useEffect(() => {
    if (active) return;
    latest.current?.beforeDisconnect?.();
    live.stop();
  }, [active, live, latest]);
  useEffect(
    () => () => {
      latest.current?.beforeDisconnect?.();
      live.stop();
    },
    [agentId, live, latest],
  );
}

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
    setExpanded: live.setExpanded,
    focusCanvas: live.focusCanvas,
  };
}
