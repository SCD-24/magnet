import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type MutableRefObject,
  type PointerEvent,
} from 'react';

/** How long a touch must be held to open the menu. */
export const LONG_PRESS_MS = 500;
/** How far a touch may drift before the long-press is abandoned. */
export const MOVE_TOLERANCE_PX = 10;

const TOUCH = 'touch';

/** Where and for which agent the context menu is open. */
export interface RowMenuTarget {
  agentId: string;
  x: number;
  y: number;
}

/** Event handlers to spread onto a rail row's button. */
export interface RowMenuProps {
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
}

type OpenMenu = (agentId: string, x: number, y: number) => void;

interface PressState {
  timer: number | undefined;
  origin: { x: number; y: number } | null;
  swallowClick: boolean;
}

type PressRef = MutableRefObject<PressState>;

function isMenuKey(event: KeyboardEvent): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

/** Browsers also fire `contextmenu` after a keyboard open; this flag ignores that echo. */
function useKeyboardEcho() {
  const active = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const arm = useCallback(() => {
    active.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      active.current = false;
    }, 0);
  }, []);
  return { active, arm };
}

function pressStart(state: PressRef, cancel: () => void, open: OpenMenu, agentId: string) {
  return (event: PointerEvent<HTMLElement>): void => {
    // A stale flag (long-press without a following click) must not eat a later mouse click.
    state.current.swallowClick = false;
    if (event.pointerType !== TOUCH) return;
    const { clientX: x, clientY: y } = event;
    cancel();
    state.current.origin = { x, y };
    state.current.timer = window.setTimeout(() => {
      state.current.timer = undefined;
      state.current.swallowClick = true;
      open(agentId, x, y);
    }, LONG_PRESS_MS);
  };
}

function pressMove(state: PressRef, cancel: () => void) {
  return (event: PointerEvent<HTMLElement>): void => {
    const from = state.current.origin;
    if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > MOVE_TOLERANCE_PX) {
      cancel();
    }
  };
}

function clickSwallower(state: PressRef) {
  return (event: MouseEvent<HTMLElement>): void => {
    if (!state.current.swallowClick) return;
    state.current.swallowClick = false;
    event.preventDefault();
    event.stopPropagation();
  };
}

function useLongPress(open: OpenMenu) {
  const state = useRef<PressState>({ timer: undefined, origin: null, swallowClick: false });
  const cancel = useCallback(() => {
    window.clearTimeout(state.current.timer);
    state.current.timer = undefined;
    state.current.origin = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  return {
    start: (agentId: string) => pressStart(state, cancel, open, agentId),
    move: pressMove(state, cancel),
    swallow: clickSwallower(state),
    cancel,
  };
}

function bindRow(
  agentId: string,
  open: OpenMenu,
  echo: ReturnType<typeof useKeyboardEcho>,
  press: ReturnType<typeof useLongPress>,
): RowMenuProps {
  return {
    onContextMenu: (event) => {
      event.preventDefault();
      if (!echo.active.current) open(agentId, event.clientX, event.clientY);
    },
    onKeyDown: (event) => {
      if (!isMenuKey(event)) return;
      event.preventDefault();
      echo.arm();
      const rect = event.currentTarget.getBoundingClientRect();
      open(agentId, rect.left, rect.bottom);
    },
    onPointerDown: press.start(agentId),
    onPointerUp: press.cancel,
    onPointerCancel: press.cancel,
    onPointerMove: press.move,
    onClickCapture: press.swallow,
  };
}

/**
 * Open state of the rail row context menu and the handlers that open it: right-click,
 * Shift+F10, the ContextMenu key and a touch long-press. Focus restoration is up to the caller.
 * @returns the open target (or null), a per-row props factory, a close function and `open`.
 */
export function useRowContextMenu() {
  const [target, setTarget] = useState<RowMenuTarget | null>(null);
  const echo = useKeyboardEcho();
  const open: OpenMenu = (agentId, x, y) => setTarget({ agentId, x, y });
  const press = useLongPress(open);
  const close = useCallback(() => setTarget(null), []);
  return { target, close, open, rowProps: (id: string) => bindRow(id, open, echo, press) };
}
