import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ComputerViewState } from '@magnet/api-contract';
import type { ComputerAccess } from '../computerApi';
import type { StreamFactory } from '../stream';
import { useComputerStatus } from './useComputerStatus';
import { useControl, type ControlState } from './useControl';
import { useLiveView, type LiveViewControl } from './useLiveView';

/** What {@link useComputerSession} needs. */
export interface SessionOptions {
  access: ComputerAccess;
  agentId: string;
  /** True while the Computer tab is showing. */
  active: boolean;
  /** Live events; without it the lock follows status reads and responses only. */
  stream?: StreamFactory | undefined;
  onUnauthorized: () => void;
}

/** Moves focus to the Hand back button: Shift+F12 leaves the remote keyboard. */
export function focusHandBack(): void {
  document.querySelector<HTMLElement>('[data-control-action="hand-back"]')?.focus();
}

/** Input follows who drives: on while this window holds the lock, off the moment it does not. */
function useInputSync(live: LiveViewControl, control: ControlState): void {
  const { setInteractive, phase } = live;
  const { driving } = control;
  useEffect(() => setInteractive(driving), [setInteractive, driving, phase]);
}

/**
 * A view that ended because the computer slept watches again when the polled status turns to
 * running. It fires on that change only, so a watch that ends asleep again does not loop, and it
 * never opens a view the user did not have, nor one that ended for another reason.
 */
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

/** Asks for the lock; a successful take over also opens the full-window viewer. */
function requestControl(control: ControlState, which: Deferred, onTakenOver: () => void): void {
  if (which === 'control_here') void control.controlHere();
  else void control.takeOver().then((ok) => ok && onTakenOver());
}

/**
 * Take over and Control here need the live view. When it is not open they wake and connect first,
 * then ask for control once it is live.
 */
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

/** The status line's ref and a request to focus it once the next commit has settled. */
function useStatusFocus() {
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [focusStatus, setFocusStatus] = useState(false);
  useEffect(() => {
    if (focusStatus) statusRef.current?.focus();
    setFocusStatus(false);
  }, [focusStatus]);
  return [statusRef, () => setFocusStatus(true)] as const;
}

/**
 * When the lock returns by itself the viewer that was open for driving closes, so the notice and
 * status line show, and focus lands on the status line.
 */
function useReturnedFocus(
  live: LiveViewControl,
  control: ControlState,
  expanded: boolean,
  setExpanded: (on: boolean) => void,
) {
  const [statusRef, focusStatusSoon] = useStatusFocus();
  const returned = control.notice?.kind === 'returned';
  // Read when the notice appears: opening the viewer later must not close it again, and only a
  // viewer open because the user was driving closes.
  const wasExpanded = useRef(expanded);
  wasExpanded.current = expanded;
  const wasDriving = useRef(false);
  useEffect(() => {
    // Control left the user by itself while the keyboard was in the canvas or the viewer was open.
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

/** Focus follows the lock: to Take over after a hand back, to the status line after a timeout. */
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

/** What the Computer tab shows and does, wired together. */
export interface ComputerSession {
  control: ControlState;
  /** True until the first status read settles. */
  loading: boolean;
  /** True while the last status read failed. */
  failed: boolean;
  live: LiveViewControl;
  expanded: boolean;
  setExpanded: (on: boolean) => void;
  /** Stops watching; hands back first when driving. */
  stop: () => void;
  takeOver: () => void;
  controlHere: () => void;
  handBack: () => void;
  statusRef: RefObject<HTMLParagraphElement | null>;
  takeOverRef: RefObject<HTMLButtonElement | null>;
  /** Shows a state at once (waking after an accepted restart) and polls on from it. */
  assume: (state: ComputerViewState) => void;
  /** Reads the status now and restarts the poll timer. */
  refresh: () => void;
}

/** The polled status and the input lock merged over it. */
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

/** The live view, which hands back before it disconnects and stops driving when it ends. */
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
    onEnded: (end) => {
      setExpanded(false);
      control.stopDriving();
      if (end === 'session') onUnauthorized();
      polled.refresh();
    },
  });
}

/** The actions of the tab: stop, take over, control here and hand back. */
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

/**
 * Status polling, the input lock and the live view of one agent's Computer tab. Who drives sets
 * whether the live view takes input; handing back, leaving the tab or closing the panel returns
 * the lock before the view disconnects.
 * @param options - access, agent, tab activity, stream and the unauthorized handler.
 * @returns the pieces the tab renders and the actions it offers.
 */
export function useComputerSession(options: SessionOptions): ComputerSession {
  const [expanded, setExpanded] = useState(false);
  const viewer = useRef<string | undefined>(undefined);
  const merged = usePolledControl(options, viewer);
  const { control, polled } = merged;
  const live = useSessionLive(options, merged, setExpanded, viewer);
  useInputSync(live, control);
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
