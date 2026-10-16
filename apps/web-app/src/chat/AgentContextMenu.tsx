import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';

/** Why the menu asks to close: Escape/Tab, a press outside, or a chosen action. */
export type MenuCloseReason = 'escape' | 'outside' | 'action';

/** Props of AgentContextMenu. */
export interface AgentContextMenuProps {
  /** Viewport position of the menu's top-left corner. */
  x: number;
  y: number;
  /** Whether the row has unread replies. */
  unread: boolean;
  /** False when hiding would leave the rail empty; the item is then aria-disabled. */
  canHide: boolean;
  onOpenDetails: () => void;
  onMarkRead: () => void;
  onHide: () => void;
  /** Dismisses the menu. */
  onClose: (reason: MenuCloseReason) => void;
}

type CloseMenu = (reason: MenuCloseReason) => void;

const ITEM_SELECTOR = '[role="menuitem"]';

function itemsOf(root: RefObject<HTMLDivElement>): HTMLElement[] {
  return Array.from(root.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
}

function useMenuLifecycle(root: RefObject<HTMLDivElement>, close: CloseMenu) {
  useEffect(() => {
    itemsOf(root)[0]?.focus();
  }, [root]);
  useEffect(() => {
    const onDown = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) close('outside');
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [root, close]);
}

function targetIndex(key: string, index: number, count: number): number | null {
  switch (key) {
    case 'ArrowDown':
      return (index + 1) % count;
    case 'ArrowUp':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

function menuKeyHandler(root: RefObject<HTMLDivElement>, close: CloseMenu) {
  return (event: KeyboardEvent): void => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      close('escape');
      return;
    }
    const items = itemsOf(root);
    const active = items.indexOf(document.activeElement as HTMLElement);
    const next = targetIndex(event.key, active, items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };
}

interface ItemProps {
  label: string;
  disabled?: boolean;
  onChoose: () => void;
}

function Item({ label, disabled = false, onChoose }: ItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) onChoose();
      }}
    >
      {label}
    </button>
  );
}

/**
 * Context menu of a rail row with Open details, Mark read and Hide from sidebar.
 * @param props - position, row state and the action callbacks.
 * @returns the menu popover.
 */
export function AgentContextMenu(props: AgentContextMenuProps) {
  const { x, y, unread, canHide, onOpenDetails, onMarkRead, onHide, onClose } = props;
  const root = useRef<HTMLDivElement>(null);
  useMenuLifecycle(root, onClose);
  const choose = (action: () => void) => (): void => {
    action();
    onClose('action');
  };
  return (
    <div
      ref={root}
      role="menu"
      aria-label="Agent actions"
      tabIndex={-1}
      className="rail-menu"
      data-unread={unread ? '' : undefined}
      style={{ position: 'fixed', left: x, top: y }}
      onKeyDown={menuKeyHandler(root, onClose)}
    >
      <Item label="Open details" onChoose={choose(onOpenDetails)} />
      <Item label="Mark read" onChoose={choose(onMarkRead)} />
      <Item label="Hide from sidebar" disabled={!canHide} onChoose={choose(onHide)} />
    </div>
  );
}
