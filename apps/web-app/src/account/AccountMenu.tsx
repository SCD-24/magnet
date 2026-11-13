import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { agentInitials } from '../chat/agentLogo';

/** Props of AccountMenu. */
export interface AccountMenuProps {
  username: string;
  /** Opens the System page; the item is omitted when not given. */
  onSystem?: () => void;
  /** Opens the Admin page; the item is omitted when not given. */
  onAdmin?: () => void;
  /** Opens the Computer page (the shared computer); the item is omitted when not given. */
  onComputer?: () => void;
  /** Opens the Agents page; the item is omitted when not given. */
  onAgents?: () => void;
  /** Opens the Skills page; the item is omitted when not given. */
  onSkills?: () => void;
  /** Opens the Lessons page; the item is omitted when not given. */
  onBrain?: () => void;
  /** Opens the Tools page; the item is omitted when not given. */
  onTools?: () => void;
  /** Opens the Connections page; the item is omitted when not given. */
  onConnections?: () => void;
  /** Opens the Review page; the item is omitted when not given. */
  onReview?: () => void;
  /** Proposals waiting for review, shown as a badge on the Review item; hidden at 0. */
  reviewCount?: number;
  onSettings: () => void;
  onSignOut: () => void;
}

function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, close, root]);
}

function useMenuKeyboard(root: RefObject<HTMLDivElement | null>, close: () => void) {
  return (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      // Marks the key as handled so an enclosing drawer stays open.
      event.preventDefault();
      return close();
    }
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
  root: RefObject<HTMLDivElement | null>;
  close: () => void;
}

function MenuItem({ label, action }: { label: string; action: () => void }) {
  return (
    <button type="button" role="menuitem" onClick={action}>
      {label}
    </button>
  );
}

/** The Review item; its badge shows the pending count, and the name says it. */
function ReviewItem({ count = 0, action }: { count?: number; action: () => void }) {
  const name = count > 0 ? `Review, ${count} pending` : 'Review';
  return (
    <button type="button" role="menuitem" aria-label={name} onClick={action}>
      Review
      {count > 0 && (
        <span className="system-badge account-badge" aria-hidden="true">
          {count}
        </span>
      )}
    </button>
  );
}

function PageItems(props: PopoverProps & { choose: (action: () => void) => () => void }) {
  const { onAdmin, onComputer, onSystem, onAgents, onSkills, onBrain, onTools, onConnections } =
    props;
  const { onReview, reviewCount, choose } = props;
  return (
    <>
      {onSystem && <MenuItem label="System" action={choose(onSystem)} />}
      {onComputer && <MenuItem label="Computer" action={choose(onComputer)} />}
      {onAdmin && <MenuItem label="Admin" action={choose(onAdmin)} />}
      {onAgents && <MenuItem label="Agents" action={choose(onAgents)} />}
      {onSkills && <MenuItem label="Skills" action={choose(onSkills)} />}
      {onBrain && <MenuItem label="Lessons" action={choose(onBrain)} />}
      {onTools && <MenuItem label="Tools" action={choose(onTools)} />}
      {onConnections && <MenuItem label="Connections" action={choose(onConnections)} />}
      {onReview && <ReviewItem count={reviewCount} action={choose(onReview)} />}
    </>
  );
}

function MenuPopover(props: PopoverProps) {
  const { username, root, close, onSettings, onSignOut } = props;
  const onKeyDown = useMenuKeyboard(root, close);
  const choose = (action: () => void) => (): void => {
    close();
    action();
  };
  return (
    <div role="menu" tabIndex={-1} className="account-menu" onKeyDown={onKeyDown}>
      <p className="account-name">{username}</p>
      <PageItems {...props} choose={choose} />
      <MenuItem label="Settings" action={choose(onSettings)} />
      <hr className="account-separator" />
      <MenuItem label="Sign out" action={choose(onSignOut)} />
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

function RowContent({ initials, username }: { initials: string; username: string }) {
  return (
    <>
      <span className="account-avatar" aria-hidden="true">
        {initials}
      </span>{' '}
      <span className="account-username">{username}</span>
      <svg className="account-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </>
  );
}

/**
 * Account row (avatar, username, chevron) that opens a menu with System, Computer, Agents, Skills,
 * Lessons, Tools, Connections, Review (with its pending count), Settings and Sign out.
 * The button name starts with the visible initials so it contains its visible label (WCAG 2.5.3).
 * @param props - username and the action callbacks.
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
        aria-label={`${initials} ${props.username}: Account menu for ${props.username}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <RowContent initials={initials} username={props.username} />
      </button>
      {open && <MenuPopover {...props} root={root} close={close} />}
    </div>
  );
}
