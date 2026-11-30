import { useEffect, useRef, type ReactNode } from 'react';
import { CommandNotice } from './CommandNotice';
import type { CommandHost, PostedNotice } from './useCommandHost';

interface ItemProps {
  notice: PostedNotice;
  onDismiss: (id: number) => void;
}

/** One notice as a thread item, scrolled into view when it appears. */
function NoticeItem({ notice, onDismiss }: ItemProps) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <li ref={ref} className="turn turn-command-notice">
      <CommandNotice notice={notice.card} onDismiss={() => onDismiss(notice.id)} announce={false} />
    </li>
  );
}

/**
 * The open thread's notices as items of the thread list (after its other entries).
 * @param props - the command host.
 * @returns the list items.
 */
export function CommandNoticeItems({ host }: { host: CommandHost }) {
  return (
    <>
      {host.notices.map((notice) => (
        <NoticeItem key={notice.id} notice={notice} onDismiss={host.dismiss} />
      ))}
    </>
  );
}

/**
 * The open thread's notices in their own list, for where the thread shows no list (its empty state).
 * @param props - the command host.
 * @returns the list, or nothing without notices.
 */
export function CommandNoticeList({ host }: { host: CommandHost }) {
  if (host.notices.length === 0) return null;
  return (
    <ul className="command-notices" aria-label="Command output">
      <CommandNoticeItems host={host} />
    </ul>
  );
}

/**
 * A thread's `preflight` and `empty` slots with the open thread's notices added: after the
 * thread's own items, or under its empty state.
 * @param host - the command host.
 * @param slots - the thread's own preflight items and empty state.
 * @returns the slots to give the thread.
 */
export function withNotices(
  host: CommandHost,
  slots: { preflight: ReactNode; empty: ReactNode },
): { preflight: ReactNode; empty: ReactNode } {
  return {
    preflight: (
      <>
        {slots.preflight}
        <CommandNoticeItems host={host} />
      </>
    ),
    empty: (
      <>
        {slots.empty}
        <CommandNoticeList host={host} />
      </>
    ),
  };
}

/**
 * The always-present polite live region that speaks each new notice of the open thread once; the
 * cards themselves are not live regions, so nothing is spoken twice.
 * @param props - the command host.
 * @returns the visually hidden region.
 */
export function CommandAnnouncer({ host }: { host: CommandHost }) {
  return (
    <div className="visually-hidden" aria-live="polite" aria-atomic="true">
      {host.announcement}
    </div>
  );
}
