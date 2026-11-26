import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { DEFAULT_AGENT_REASON } from './defaultAgentReason';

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
  /** Opens the panel on the agent's profile; without it the entry is not shown. */
  onEditProfile?: () => void;
  /** Opens the rename dialog; without it, or for an archived agent, the entry is not shown. */
  onRename?: () => void;
  /** Opens the Move to section… dialog; without it, or for an archived agent, the entry is not shown. */
  onMoveToSection?: () => void;
  onMarkRead: () => void;
  onHide: () => void;
  /** Archives or unarchives the agent; without it the lifecycle entries are not shown. */
  onToggleArchive?: () => void;
  /** Asks to permanently delete the agent; enabled only while it is archived. */
  onDelete?: () => void;
  /** Whether the agent is archived. */
  archived?: boolean;
  /** Whether the agent is hidden from the sidebar; the Hide entry then reads Show in sidebar. */
  hidden?: boolean;
  /** Whether this is the user's first agent, which can be neither archived nor deleted. */
  isDefault?: boolean;
  /** Dismisses the menu. */
  onClose: (reason: MenuCloseReason) => void;
}

type CloseMenu = (reason: MenuCloseReason) => void;

const ITEM_SELECTOR = '[role="menuitem"]';

function itemsOf(root: RefObject<HTMLDivElement | null>): HTMLElement[] {
  return Array.from(root.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
}

function useMenuLifecycle(root: RefObject<HTMLDivElement | null>, close: CloseMenu) {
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

function menuKeyHandler(root: RefObject<HTMLDivElement | null>, close: CloseMenu) {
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
  /** Styles the entry as a destructive action. */
  danger?: boolean;
  /** Why the entry is disabled; shown under the label and read as its description. */
  reason?: string;
  onChoose: () => void;
}

/**
 * One menu entry; aria-disabled items stay focusable but do nothing.
 * @param props - label, disabled flag and the chosen callback.
 * @returns the menu item.
 */
export function MenuItem({ label, disabled = false, danger = false, reason, onChoose }: ItemProps) {
  const id = useId();
  const why = disabled ? reason : undefined;
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      aria-disabled={disabled || undefined}
      aria-describedby={why ? `${id}-reason` : undefined}
      data-danger={danger || undefined}
      onClick={() => {
        if (!disabled) onChoose();
      }}
    >
      <ItemLabel id={id} label={label} reason={why} />
    </button>
  );
}

function ItemLabel(props: { id: string; label: string; reason?: string }) {
  const { id, label, reason } = props;
  if (!reason) return <>{label}</>;
  return (
    <>
      {label}
      <span id={`${id}-reason`} className="rail-menu-reason" aria-hidden="true">
        {reason}
      </span>
    </>
  );
}

interface MenuShellProps {
  x: number;
  y: number;
  label: string;
  unread?: boolean;
  onClose: CloseMenu;
  children: ReactNode;
}

/** Shifts the menu back inside the viewport when its position would push it off an edge. */
function useKeepInViewport(root: RefObject<HTMLDivElement | null>, x: number, y: number): void {
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    el.style.top = `${Math.max(0, Math.min(y, window.innerHeight - box.height))}px`;
    el.style.left = `${Math.max(0, Math.min(x, window.innerWidth - box.width))}px`;
  }, [root, x, y]);
}

/**
 * The popover frame shared by the rail context menus: positioning, initial focus, arrow-key
 * navigation, Escape/Tab and outside-press dismissal.
 * @param props - position, accessible name, close callback and the menu items.
 * @returns the menu popover.
 */
export function MenuShell({ x, y, label, unread, onClose, children }: MenuShellProps) {
  const root = useRef<HTMLDivElement>(null);
  useMenuLifecycle(root, onClose);
  useKeepInViewport(root, x, y);
  return (
    <div
      ref={root}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className="rail-menu"
      data-unread={unread ? '' : undefined}
      style={{ position: 'fixed', left: x, top: y }}
      onKeyDown={menuKeyHandler(root, onClose)}
    >
      {children}
    </div>
  );
}

/** Why Delete is off for an agent that is still active. */
export const ARCHIVE_FIRST_REASON = 'Archive this agent first.';

interface LifecycleItemsProps {
  archived: boolean;
  isDefault: boolean;
  onToggleArchive: () => void;
  onDelete?: () => void;
  choose: (action: () => void) => () => void;
}

/** Archive or Unarchive, and the danger Delete that only works on an archived agent. */
function LifecycleItems(props: LifecycleItemsProps) {
  const { archived, isDefault, onToggleArchive, onDelete, choose } = props;
  const deleteReason = isDefault ? DEFAULT_AGENT_REASON : ARCHIVE_FIRST_REASON;
  return (
    <>
      <MenuItem
        label={archived ? 'Unarchive agent' : 'Archive agent'}
        disabled={isDefault && !archived}
        reason={DEFAULT_AGENT_REASON}
        onChoose={choose(onToggleArchive)}
      />
      {onDelete && (
        <MenuItem
          label="Delete permanently…"
          danger
          disabled={!archived || isDefault}
          reason={deleteReason}
          onChoose={choose(onDelete)}
        />
      )}
    </>
  );
}

function Lifecycle(props: AgentContextMenuProps & { choose: LifecycleItemsProps['choose'] }) {
  if (!props.onToggleArchive) return null;
  const { archived = false, isDefault = false, onToggleArchive, onDelete, choose } = props;
  const items = { archived, isDefault, onToggleArchive, onDelete, choose };
  return <LifecycleItems {...items} />;
}

/**
 * Context menu of a rail row with Open details, Edit profile, Rename… and Move to section… (active agents), Mark read, Hide from sidebar and,
 * when given, Archive or Unarchive and Delete permanently.
 * @param props - position, row state and the action callbacks.
 * @returns the menu popover.
 */
export function AgentContextMenu(props: AgentContextMenuProps) {
  const { x, y, unread, canHide, onOpenDetails, onEditProfile, onRename, onMarkRead } = props;
  const { onHide, onClose } = props;
  const choose = (action: () => void) => (): void => {
    action();
    onClose('action');
  };
  return (
    <MenuShell x={x} y={y} label="Agent actions" unread={unread} onClose={onClose}>
      <MenuItem label="Open details" onChoose={choose(onOpenDetails)} />
      {onEditProfile && <MenuItem label="Edit profile" onChoose={choose(onEditProfile)} />}
      {onRename && !props.archived && <MenuItem label="Rename…" onChoose={choose(onRename)} />}
      {props.onMoveToSection && !props.archived && (
        <MenuItem label="Move to section…" onChoose={choose(props.onMoveToSection)} />
      )}
      <MenuItem label="Mark read" onChoose={choose(onMarkRead)} />
      <MenuItem
        label={props.hidden ? 'Show in sidebar' : 'Hide from sidebar'}
        disabled={!props.hidden && !canHide}
        onChoose={choose(onHide)}
      />
      <Lifecycle {...props} choose={choose} />
    </MenuShell>
  );
}
