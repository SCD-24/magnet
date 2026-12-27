import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ComputerViewState } from '@magnet/api-contract';
import type { ComputerAccess } from '../computerApi';
import type { StreamFactory } from '../stream';
import { useComputerStatus } from './useComputerStatus';
import { useControl, type ControlState } from './useControl';
import { useLiveView, type LiveViewControl } from './useLiveView';

export interface SessionOptions {
  access: ComputerAccess;
  agentId: string;
  active: boolean;
  stream?: StreamFactory | undefined;
  onUnauthorized: () => void;
}

export function focusHandBack(): void {
  document.querySelector<HTMLElement>('[data-control-action="hand-back"]')?.focus();
}

function useInputSync(live: LiveViewControl, control: ControlState): void {
  const { setInteractive, phase } = live;
  const { driving } = control;
  useEffect(() => setInteractive(driving), [setInteractive, driving, phase]);
}

function useRewatchOnWake(
  live: LiveViewControl,
  state: ComputerViewState | undefined,
  active: boolean,
): void {
  const running = state === 'agent' || state === 'user';
  const wasRunning = useRef(running);
  const { phase, end, watch } = live;
  useEffect(() => {
    const woke = running && !wasRunning.current;
    wasRunning.current = running;
    if (woke && active && phase === 'ended' && end === 'asleep') watch();
  }, [running, active, phase, end, watch]);
}

type Deferred = 'take_over' | 'control_here';

function requestControl(control: ControlState, which: Deferred, onTakenOver: () => void): void {
  if (which === 'control_here') void control.controlHere();
  else void control.takeOver().then((ok) => ok && onTakenOver());
}

function useDeferredControl(live: LiveViewControl, control: ControlState, onTakenOver: () => void) {
  const [deferred, setDeferred] = useState<Deferred | null>(null);
  const { phase } = live;
  useEffect(() => {
    if (!deferred) return;
    if (phase === 'ended') setDeferred(null);
    if (phase !== 'live') return;
    setDeferred(null);
    requestControl(control, deferred, onTakenOver);
  }, [deferred, phase, control, onTakenOver]);
  const ask = (which: Deferred): void => {
    if (phase === 'live') requestControl(control, which, onTakenOver);
    else {
      setDeferred(which);
      if (phase === 'idle' || phase === 'ended') live.watch();
    }
  };
  return { ask, cancel: () => setDeferred(null) };
}

function useStatusFocus() {
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [focusStatus, setFocusStatus] = useState(false);
  useEffect(() => {
    if (focusStatus) statusRef.current?.focus();
    setFocusStatus(false);
  }, [focusStatus]);
  return [statusRef, () => setFocusStatus(true)] as const;
}

function useReturnedFocus(
  live: LiveViewControl,
  control: ControlState,
  expanded: boolean,
  setExpanded: (on: boolean) => void,
) {
  const [statusRef, focusStatusSoon] = useStatusFocus();
  const returned = control.notice?.kind === 'returned';
  const wasExpanded = useRef(expanded);
  wasExpanded.current = expanded;
  const wasDriving = useRef(false);
  useEffect(() => {
    if (!returned) return;
    const open = wasExpanded.current && wasDriving.current;
    if (open) setExpanded(false);
    if (open || live.host.contains(document.activeElement)) focusStatusSoon();
  }, [returned, live.host, setExpanded]);
  useEffect(() => {
    wasDriving.current = control.driving;
  }, [control.driving]);
  return statusRef;
}

function useFocusMoves(
  live: LiveViewControl,
  control: ControlState,
  expanded: boolean,
  setExpanded: (on: boolean) => void,
) {
  const statusRef = useReturnedFocus(live, control, expanded, setExpanded);
  const takeOverRef = useRef<HTMLButtonElement>(null);
  const [refocus, setRefocus] = useState(false);
  useEffect(() => {
    if (refocus) takeOverRef.current?.focus();
    setRefocus(false);
  }, [refocus]);
  const closeAndRefocus = (): void => {
    setExpanded(false);
    setRefocus(true);
  };
  return { statusRef, takeOverRef, closeAndRefocus };
}

export interface ComputerSession {
  control: ControlState;
  loading: boolean;
  failed: boolean;
  live: LiveViewControl;
  expanded: boolean;
  setExpanded: (on: boolean) => void;
  stop: () => void;
  takeOver: () => void;
  controlHere: () => void;
  handBack: () => void;
  statusRef: RefObject<HTMLParagraphElement | null>;
  takeOverRef: RefObject<HTMLButtonElement | null>;
  assume: (state: ComputerViewState) => void;
  refresh: () => void;
}

function usePolledControl(
  { access, agentId, active, stream, onUnauthorized }: SessionOptions,
  viewer: { current: string | undefined },
) {
  const polled = useComputerStatus({ api: access.api, agentId, enabled: active, onUnauthorized });
  const { status, refresh } = polled;
  const control = useControl({
    api: access.api,
    agentId,
    status,
    stream,
    enabled: active,
    viewerId: () => viewer.current,
    refresh,
    onUnauthorized,
  });
  return { polled, control };
}

function useSessionLive(
  { access, agentId, active, onUnauthorized }: SessionOptions,
  { polled, control }: ReturnType<typeof usePolledControl>,
  setExpanded: (on: boolean) => void,
  viewer: { current: string | undefined },
): LiveViewControl {
  return useLiveView({
    access,
    agentId,
    state: control.status?.state,
    active,
    driving: control.driving,
    beforeDisconnect: control.release,
    onInput: control.dismissWarning,
    onLeaveKeyboard: focusHandBack,
    onViewer: (id) => void (viewer.current = id),
    onWake: () => polled.assume('waking'),
    onWoken: () => polled.refresh(),
    onEnded: (end) => {
      setExpanded(false);
      control.stopDriving();
      if (end === 'session') onUnauthorized();
      polled.refresh();
    },
  });
}

function useActions(
  session: Pick<ComputerSession, 'control' | 'live' | 'expanded' | 'setExpanded'>,
) {
  const { control, live, expanded, setExpanded } = session;
  const open = useCallback(() => setExpanded(true), [setExpanded]);
  const deferred = useDeferredControl(live, control, open);
  const focus = useFocusMoves(live, control, expanded, setExpanded);
  return {
    stop: () => {
      control.release();
      deferred.cancel();
      setExpanded(false);
      live.stop();
    },
    takeOver: () => deferred.ask('take_over'),
    controlHere: () => deferred.ask('control_here'),
    handBack: () => {
      live.setInteractive(false);
      void control.handBack().then((ok) => ok && focus.closeAndRefocus());
    },
    statusRef: focus.statusRef,
    takeOverRef: focus.takeOverRef,
  };
}

export function useComputerSession(options: SessionOptions): ComputerSession {
  const [expanded, setExpanded] = useState(false);
  const viewer = useRef<string | undefined>(undefined);
  const merged = usePolledControl(options, viewer);
  const { control, polled } = merged;
  const live = useSessionLive(options, merged, setExpanded, viewer);
  useInputSync(live, control);
  useEffect(() => live.setExpanded(expanded), [live, expanded]);
  useRewatchOnWake(live, control.status?.state, options.active);
  const actions = useActions({ control, live, expanded, setExpanded });
  return {
    control,
    loading: polled.loading,
    failed: polled.failed,
    assume: polled.assume,
    refresh: polled.refresh,
    live,
    expanded,
    setExpanded,
    ...actions,
  };
}
