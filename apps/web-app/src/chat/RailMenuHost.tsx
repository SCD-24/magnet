import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { AgentContextMenu, type MenuCloseReason } from './AgentContextMenu';
import type { RowMenuTarget } from './useRowContextMenu';

/** Optional row actions of the rail; the context menu exists only when one is given. */
export interface RailMenuHandlers {
  /** `opener` is the row button; the agent panel returns focus to it on close. */
  onOpenDetails?: (id: string, opener: HTMLElement) => void;
  /** Opens the agent panel on the agent's profile; `opener` is the row button. */
  onEditProfile?: (id: string, opener: HTMLElement) => void;
  onMarkRead?: (id: string) => void;
  onHide?: (id: string) => void;
  canHide?: (id: string) => boolean;
  /** Archives an active agent; with onUnarchive it adds the lifecycle entries to the menu. */
  onArchive?: (id: string) => void;
  onUnarchive?: (id: string) => void;
  /** Asks to permanently delete an archived agent (opens a confirmation). */
  onDelete?: (id: string) => void;
}

const ROW_SELECTOR = '[data-agent-id]';

function rowsOf(nav: RefObject<HTMLElement>): HTMLElement[] {
  return Array.from(nav.current?.querySelectorAll<HTMLElement>(ROW_SELECTOR) ?? []);
}

function rowOf(nav: RefObject<HTMLElement>, id: string | null): HTMLElement | undefined {
  const rows = rowsOf(nav);
  if (id === null) return rows.find((row) => row.getAttribute('aria-current') === 'true');
  return rows.find((row) => row.dataset.agentId === id);
}

/**
 * Focus handoff after the menu unmounts: `request(id)` focuses that row after the next render,
 * `request(null)` the selected row (which may change in the same update, e.g. after Hide).
 * @param nav - the rail's nav element.
 * @returns the request function.
 */
export function useRailFocus(nav: RefObject<HTMLElement>): (id: string | null) => void {
  const pending = useRef<{ id: string | null } | null>(null);
  useEffect(() => {
    const want = pending.current;
    pending.current = null;
    if (want) rowOf(nav, want.id)?.focus();
  });
  return useCallback((id) => {
    pending.current = { id };
  }, []);
}

/** Props of RailMenuHost. */
export interface RailMenuHostProps {
  target: RowMenuTarget;
  unread: boolean;
  handlers: RailMenuHandlers;
  /** Whether the row's agent is archived. */
  archived?: boolean;
  /** Whether the row's agent is the user's first agent. */
  isDefault?: boolean;
  nav: RefObject<HTMLElement>;
  close: () => void;
  restoreFocus: (id: string | null) => void;
}

/**
 * The open context menu of a rail row, wired to the rail's handlers and focus rules: Escape and
 * Mark read refocus the row, Hide focuses the selected row, Open details and outside presses leave
 * focus to the agent panel / the pointer.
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
      isDefault={props.isDefault}
      {...actions}
      onClose={(reason: MenuCloseReason) => {
        close();
        if (reason === 'escape') restoreFocus(agentId);
      }}
    />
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
    onEditProfile:
      handlers.onEditProfile &&
      ((): void => {
        const opener = rowOf(nav, agentId);
        if (opener) handlers.onEditProfile?.(agentId, opener);
      }),
    onMarkRead: (): void => {
      handlers.onMarkRead?.(agentId);
      restoreFocus(agentId);
    },
    onHide: (): void => {
      handlers.onHide?.(agentId);
      restoreFocus(null);
    },
    ...lifecycleActions(props),
  };
}

/** Archive or Unarchive (the row follows the agent into its group) and Delete. */
function lifecycleActions({ target, handlers, archived, restoreFocus }: RailMenuHostProps) {
  const { agentId } = target;
  const { onArchive, onUnarchive, onDelete } = handlers;
  if (!onArchive || !onUnarchive) return {};
  return {
    onToggleArchive: (): void => {
      restoreFocus(agentId);
      if (archived) onUnarchive(agentId);
      else onArchive(agentId);
    },
    onDelete: onDelete && ((): void => onDelete(agentId)),
  };
}
