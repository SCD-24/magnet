import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { AgentContextMenu, type MenuCloseReason } from './AgentContextMenu';
import type { RowMenuTarget } from './useRowContextMenu';

export interface RailMenuHandlers {
  onOpenDetails?: (id: string, opener: HTMLElement) => void;
  onEditProfile?: (id: string, opener: HTMLElement) => void;
  onRename?: (id: string, opener: HTMLElement) => void;
  onMoveToSection?: (id: string, opener: HTMLElement) => void;
  onMarkRead?: (id: string) => void;
  onHide?: (id: string) => void;
  onUnhide?: (id: string) => void;
  canHide?: (id: string) => boolean;
  onArchive?: (id: string) => void;
  onUnarchive?: (id: string) => void;
  onDelete?: (id: string) => void;
}

const ROW_SELECTOR = '[data-agent-id]';

function rowsOf(nav: RefObject<HTMLElement | null>): HTMLElement[] {
  return Array.from(nav.current?.querySelectorAll<HTMLElement>(ROW_SELECTOR) ?? []);
}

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

export type RestoreFocus = (id: string | null, main?: boolean) => void;

export function useRailFocus(nav: RefObject<HTMLElement | null>): RestoreFocus {
  const { pending, request, clear } = usePendingFocus();
  useEffect(() => {
    const want = pending.current;
    if (!want) return;
    const row = rowOf(nav, want.id, want.main);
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

export interface RailMenuHostProps {
  target: RowMenuTarget;
  unread: boolean;
  handlers: RailMenuHandlers;
  archived?: boolean;
  hidden?: boolean;
  isDefault?: boolean;
  nav: RefObject<HTMLElement | null>;
  close: () => void;
  restoreFocus: RestoreFocus;
}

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

function lifecycleActions({ target, handlers, archived, restoreFocus }: RailMenuHostProps) {
  const { agentId } = target;
  const { onArchive, onUnarchive, onDelete } = handlers;
  if (!onArchive || !onUnarchive) return {};
  return {
    onToggleArchive: (): void => {
      restoreFocus(agentId, archived);
      if (archived) onUnarchive(agentId);
      else onArchive(agentId);
    },
    onDelete: onDelete && ((): void => onDelete(agentId)),
  };
}
