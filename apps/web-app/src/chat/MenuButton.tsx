import { RAIL_DRAWER_ID } from './useRailDrawer';

export function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" fill="none" />
    </svg>
  );
}

export function MenuButton({
  onMenu,
  open,
}: {
  onMenu: (opener: HTMLElement) => void;
  open: boolean;
}) {
  return (
    <button
      type="button"
      className="chat-header-menu"
      data-rail-drawer-trigger=""
      aria-label="Open agent list"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={RAIL_DRAWER_ID}
      onClick={(e) => onMenu(e.currentTarget)}
    >
      <MenuIcon />
    </button>
  );
}
