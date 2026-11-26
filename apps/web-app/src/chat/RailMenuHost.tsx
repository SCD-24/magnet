import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { AgentContextMenu, type MenuCloseReason } from './AgentContextMenu';
import type { RowMenuTarget } from './useRowContextMenu';

/** Optional row actions of the rail; the context menu exists only when one is given. */
export interface RailMenuHandlers {
  /** `opener` is the row button; the agent panel returns focus to it on close. */
  onOpenDetails?: (id: string, opener: HTMLElement) => void;
  /** Opens the agent panel on the agent's profile; `opener` is the row button. */
  onEditProfile?: (id: string, opener: HTMLElement) => void;
  /** Opens the rename dialog for an active agent; `opener` is the row button. */
  onRename?: (id: string, opener: HTMLElement) => void;
  /** Opens the Move to section… dialog for an active agent; `opener` is the row button. */
  onMoveToSection?: (id: string, opener: HTMLElement) => void;
  onMarkRead?: (id: string) => void;
  onHide?: (id: string) => void;
  /** Shows a hidden agent in the sidebar again. */
  onUnhide?: (id: string) => void;
  canHide?: (id: string) => boolean;
  /** Archives an active agent; with onUnarchive it adds the lifecycle entries to the menu. */
  onArchive?: (id: string) => void;
  onUnarchive?: (id: string) => void;
  /** Asks to permanently delete an archived agent (opens a confirmation). */
  onDelete?: (id: string) => void;
}

const ROW_SELECTOR = '[data-agent-id]';

function rowsOf(nav: RefObject<HTMLElement | null>): HTMLElement[] {
  return Array.from(nav.current?.querySelectorAll<HTMLElement>(ROW_SELECTOR) ?? []);
}

/** The selected row, or the first main-list row when the selected one sits in a collapsed group. */
function selectedRow(rows: HTMLElement[]): HTMLElement | undefined {
  const selected = rows.find((row) => row.getAttribute('aria-current') === 'true');
  if (selected && selected.closest('[hidden]') === null) return selected;
  return rows.find((row) => row.closest('.rail-list') !== null);
}

function rowOf(
  nav: RefObject<HTMLElement | null>,
  id: string | null,
  mainOnly = false,
): HTMLElement | undefined {
  const rows = rowsOf(nav).filter((row) => !mainOnly || row.closest('.rail-list') !== null);
  if (id === null) return selectedRow(rows);
  return rows.find((row) => row.dataset.agentId === id);
}

/** Asks for focus on a row; with `main`, only once that row is in the main agent list. */
export type RestoreFocus = (id: string | null, main?: boolean) => void;

/**
 * Focus handoff after the menu unmounts: `request(id)` focuses that row after the next render,
 * `request(null)` the selected row (which may change in the same update, e.g. after Hide);
 * when the selected row sits in a collapsed group, the first main-list row takes focus.
 * @param nav - the rail's nav element.
 * @returns the request function.
 */
export function useRailFocus(nav: RefObject<HTMLElement | null>): RestoreFocus {
  const { pending, request, clear } = usePendingFocus();
  useEffect(() => {
    const want = pending.current;
    if (!want) return;
    const row = rowOf(nav, want.id, want.main);
    // A main-list request outlives renders until the row arrives (e.g. after an unarchive call).
    if (!row && want.main) return;
    clear();
    row?.focus();
  });
  return request;
}

interface PendingFocus {
  id: string | null;
  main: boolean;
}

/** The pending focus request; one that outlives renders is dropped on the next user input. */
function usePendingFocus() {
  const pending = useRef<PendingFocus | null>(null);
  const drop = useRef<(() => void) | null>(null);
  const clear = useCallback((): void => {
    pending.current = null;
    drop.current?.();
    drop.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  const request = useCallback<RestoreFocus>(
    (id, main = false) => {
      clear();
      pending.current = { id, main };
      if (!main) return;
      const events = ['pointerdown', 'keydown'] as const;
      events.forEach((name) => document.addEventListener(name, clear, true));
      drop.current = () =>
        events.forEach((name) => document.removeEventListener(name, clear, true));
    },
    [clear],
  );
  return { pending, request, clear };
}

/** Props of RailMenuHost. */
export interface RailMenuHostProps {
  target: RowMenuTarget;
  unread: boolean;
  handlers: RailMenuHandlers;
  /** Whether the row's agent is archived. */
  archived?: boolean;
  /** Whether the row's agent is hidden from the sidebar. */
  hidden?: boolean;
  /** Whether the row's agent is the user's first agent. */
  isDefault?: boolean;
  nav: RefObject<HTMLElement | null>;
  close: () => void;
  restoreFocus: RestoreFocus;
}

/**
 * The open context menu of a rail row, wired to the rail's handlers and focus rules: Escape and
 * Mark read refocus the row, Hide focuses the visible selected row (else the first main-list row),
 * Open details and outside presses leave focus to the agent panel / the pointer.
 * @param props - menu target, handlers and focus helpers.
 * @returns the menu.
 */
export function RailMenuHost(props: RailMenuHostProps) {
  const { target, unread, handlers, close, restoreFocus } = props;
  const { agentId } = target;
  const actions = menuActions(props);
  return (
    <AgentContextMenu
      x={target.x}
      y={target.y}
      unread={unread}
      canHide={handlers.canHide?.(agentId) ?? true}
      archived={props.archived}
      hidden={props.hidden}
      isDefault={props.isDefault}
      {...actions}
      onClose={(reason: MenuCloseReason) => {
        close();
        if (reason === 'escape') restoreFocus(agentId);
      }}
    />
  );
}

/** A row action that gets the row button as its opener; absent when the handler is. */
function openerAction(
  { target, nav }: RailMenuHostProps,
  handler?: (id: string, opener: HTMLElement) => void,
) {
  return (
    handler &&
    ((): void => {
      const opener = rowOf(nav, target.agentId);
      if (opener) handler(target.agentId, opener);
    })
  );
}

function menuActions(props: RailMenuHostProps) {
  const { target, handlers, nav, restoreFocus } = props;
  const { agentId } = target;
  return {
    onOpenDetails: (): void => {
      const opener = rowOf(nav, agentId);
      if (opener) handlers.onOpenDetails?.(agentId, opener);
    },
    onEditProfile: openerAction(props, handlers.onEditProfile),
    onRename: openerAction(props, handlers.onRename),
    onMoveToSection: openerAction(props, handlers.onMoveToSection),
    onMarkRead: (): void => {
      handlers.onMarkRead?.(agentId);
      restoreFocus(agentId);
    },
    onHide: hideAction(props),
    ...lifecycleActions(props),
  };
}

/** Hide focuses the visible selected row, else the first main row; Show focuses the row back. */
function hideAction({ target, handlers, hidden, restoreFocus }: RailMenuHostProps) {
  return (): void => {
    if (hidden) {
      restoreFocus(target.agentId, true);
      handlers.onUnhide?.(target.agentId);
      return;
    }
    handlers.onHide?.(target.agentId);
    restoreFocus(null);
  };
}

/** Archive or Unarchive (the row follows the agent into its group) and Delete. */
function lifecycleActions({ target, handlers, archived, restoreFocus }: RailMenuHostProps) {
  const { agentId } = target;
  const { onArchive, onUnarchive, onDelete } = handlers;
  if (!onArchive || !onUnarchive) return {};
  return {
    onToggleArchive: (): void => {
      // An unarchived row reaches the main list only when the call returns.
      restoreFocus(agentId, archived);
      if (archived) onUnarchive(agentId);
      else onArchive(agentId);
    },
    onDelete: onDelete && ((): void => onDelete(agentId)),
  };
}
