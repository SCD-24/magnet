import { useEffect, useRef, useSyncExternalStore, type KeyboardEvent } from 'react';
import type { AgentChatLink } from './AgentMessageCard';
import {
  detail,
  dismissAway,
  getAway,
  headline,
  resetAway,
  setChatCovered,
  subscribeAway,
  type AwayNotice,
} from './awayNotice';

const OPEN_LABEL = 'Open chat';
const DISMISS_LABEL = 'Dismiss notice';

interface RowProps {
  notice: AwayNotice;
  onOpen: (link: AgentChatLink) => void;
  onDismiss: (id: number) => void;
}

/** Esc inside a notice dismisses it; the agent panel also closes on Esc unless it is prevented. */
function escapeDismiss(id: number, onDismiss: (id: number) => void) {
  return (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onDismiss(id);
  };
}

function Buttons({ notice, onOpen, onDismiss }: RowProps) {
  const open = (): void => {
    dismissAway(notice.id);
    onOpen(notice.link);
  };
  const escape = escapeDismiss(notice.id, onDismiss);
  return (
    <>
      <button type="button" className="button away-notice-open" onClick={open} onKeyDown={escape}>
        {OPEN_LABEL}
      </button>
      <button
        type="button"
        className="away-notice-dismiss"
        aria-label={DISMISS_LABEL}
        onClick={() => onDismiss(notice.id)}
        onKeyDown={escape}
      >
        <span aria-hidden="true">×</span>
      </button>
    </>
  );
}

function NoticeRow(props: RowProps) {
  const { notice } = props;
  const second = detail(notice);
  const className = notice.failed ? 'away-notice away-notice-failed' : 'away-notice';
  return (
    <div role="group" aria-label="Notice" className={className}>
      <div className="away-notice-text">
        <p className="away-notice-title">{headline(notice)}</p>
        {second !== '' && <p className="away-notice-detail">{second}</p>}
      </div>
      <Buttons {...props} />
    </div>
  );
}

const FOCUS_MARK = 'data-away-focus';

/** Where focus goes when no notice is left: a visible page's heading, else the open chat. */
function restTarget(): HTMLElement | null {
  const visible = (element: HTMLElement): boolean => element.closest('[hidden]') === null;
  const heading = Array.from(document.querySelectorAll<HTMLElement>("h1[tabindex='-1']"));
  return (
    heading.find(visible) ??
    document.querySelector<HTMLElement>('.thread[role="region"]') ??
    document.querySelector<HTMLElement>('textarea[aria-label="Message"]')
  );
}

/** Focuses a target by script; the mark lets the stylesheet skip the ring on it until it blurs. */
function focusQuietly(target: HTMLElement): void {
  target.setAttribute(FOCUS_MARK, '');
  target.addEventListener('blur', () => target.removeAttribute(FOCUS_MARK), { once: true });
  target.focus();
}

/** After a dismissal focus goes to the next notice's Open chat button, else to the page or chat. */
function moveFocus(list: HTMLElement | null, index: number): void {
  const buttons = list?.querySelectorAll<HTMLElement>('.away-notice-open') ?? [];
  const next = buttons[index + 1] ?? buttons[index - 1];
  if (next) return next.focus();
  const rest = restTarget();
  if (rest) focusQuietly(rest);
}

/**
 * Persistent notices that a /fork or /rewind the user left behind has ended: the new chat's name
 * and a button to open it. Not a live region itself: a hidden, always-mounted status region says
 * the same once, politely.
 * @param props - onOpen: opens a chat from a link.
 * @returns the notice rows and the live region.
 */
export function AwayNotices({ onOpen }: { onOpen: (link: AgentChatLink) => void }) {
  const { notices, announcement } = useSyncExternalStore(subscribeAway, getAway);
  const list = useRef<HTMLDivElement>(null);
  const dismiss = (id: number): void => {
    const at = notices.findIndex((notice) => notice.id === id);
    dismissAway(id);
    moveFocus(list.current, at);
  };
  return (
    <>
      <div className="visually-hidden" role="status" aria-live="polite">
        {/* Keyed on the newest notice: the same sentence twice is a new node, so it is spoken again. */}
        {announcement !== '' && <span key={notices[0]?.id}>{announcement}</span>}
      </div>
      <div ref={list} className="away-notices">
        {notices.map((notice) => (
          <NoticeRow key={notice.id} notice={notice} onOpen={onOpen} onDismiss={dismiss} />
        ))}
      </div>
    </>
  );
}

/**
 * The notices, and the facts they need from the shell: whether a full-page view covers the chat
 * (the user is then away from every chat). On unmount (sign-out) the notices are cleared.
 * @param props - covered: a full-page view is open; onOpen: opens a chat from a link.
 * @returns the notices.
 */
export function AwayBanner(props: { covered: boolean; onOpen: (link: AgentChatLink) => void }) {
  const { covered, onOpen } = props;
  useEffect(() => {
    setChatCovered(covered);
  }, [covered]);
  useEffect(() => () => resetAway(), []);
  return <AwayNotices onOpen={onOpen} />;
}
