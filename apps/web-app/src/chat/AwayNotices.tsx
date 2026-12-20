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

function restTarget(): HTMLElement | null {
  const visible = (element: HTMLElement): boolean => element.closest('[hidden]') === null;
  const heading = Array.from(document.querySelectorAll<HTMLElement>("h1[tabindex='-1']"));
  return (
    heading.find(visible) ??
    document.querySelector<HTMLElement>('.thread[role="region"]') ??
    document.querySelector<HTMLElement>('textarea[aria-label="Message"]')
  );
}

function focusQuietly(target: HTMLElement): void {
  target.setAttribute(FOCUS_MARK, '');
  target.addEventListener('blur', () => target.removeAttribute(FOCUS_MARK), { once: true });
  target.focus();
}

function moveFocus(list: HTMLElement | null, index: number): void {
  const buttons = list?.querySelectorAll<HTMLElement>('.away-notice-open') ?? [];
  const next = buttons[index + 1] ?? buttons[index - 1];
  if (next) return next.focus();
  const rest = restTarget();
  if (rest) focusQuietly(rest);
}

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

export function AwayBanner(props: { covered: boolean; onOpen: (link: AgentChatLink) => void }) {
  const { covered, onOpen } = props;
  useEffect(() => {
    setChatCovered(covered);
  }, [covered]);
  useEffect(() => () => resetAway(), []);
  return <AwayNotices onOpen={onOpen} />;
}
