import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { agentInitials } from '../chat/agentLogo';

/** Props of AccountMenu. */
export interface AccountMenuProps {
  username: string;
  onSettings: () => void;
  onSignOut: () => void;
}

function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLDivElement>) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, close, root]);
}

function useMenuKeyboard(root: RefObject<HTMLDivElement>, close: () => void) {
  return (event: KeyboardEvent): void => {
    if (event.key === 'Escape') return close();
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(
      root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    );
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const index = items.indexOf(document.activeElement as HTMLElement);
    items[(index + step + items.length) % items.length]?.focus();
  };
}

interface PopoverProps extends AccountMenuProps {
  root: RefObject<HTMLDivElement>;
  close: () => void;
}

function MenuPopover({ username, onSettings, onSignOut, root, close }: PopoverProps) {
  const onKeyDown = useMenuKeyboard(root, close);
  const choose = (action: () => void) => (): void => {
    close();
    action();
  };
  return (
    <div role="menu" tabIndex={-1} className="account-menu" onKeyDown={onKeyDown}>
      <p className="account-name">{username}</p>
      <button type="button" role="menuitem" onClick={choose(onSettings)}>
        Settings
      </button>
      <hr className="account-separator" />
      <button type="button" role="menuitem" onClick={choose(onSignOut)}>
        Sign out
      </button>
    </div>
  );
}

function useAccountMenu() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = (): void => {
    setOpen(false);
    button.current?.focus();
  };
  useDismiss(open, close, root);
  useEffect(() => {
    if (open) root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open]);
  return { open, setOpen, root, button, close };
}

/**
 * Avatar button that opens a menu with Settings and Sign out.
 * The button name starts with the visible initials so it contains its visible label (WCAG 2.5.3).
 * @param props - username and the two action callbacks.
 * @returns the account menu.
 */
export function AccountMenu(props: AccountMenuProps) {
  const { open, setOpen, root, button, close } = useAccountMenu();
  const initials = agentInitials(props.username);
  return (
    <div ref={root} className="account">
      <button
        ref={button}
        type="button"
        className="account-button"
        data-account-menu-trigger=""
        aria-label={`${initials}: Account menu for ${props.username}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {initials}
      </button>
      {open && <MenuPopover {...props} root={root} close={close} />}
    </div>
  );
}
