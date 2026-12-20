import { useEffect, useRef, type ReactNode } from 'react';
import { CommandNotice } from './CommandNotice';
import type { CommandHost, PostedNotice } from './useCommandHost';

interface ItemProps {
  notice: PostedNotice;
  onDismiss: (id: number) => void;
}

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

export function CommandNoticeItems({ host }: { host: CommandHost }) {
  return (
    <>
      {host.notices.map((notice) => (
        <NoticeItem key={notice.id} notice={notice} onDismiss={host.dismiss} />
      ))}
    </>
  );
}

export function CommandNoticeList({ host }: { host: CommandHost }) {
  if (host.notices.length === 0) return null;
  return (
    <ul className="command-notices" aria-label="Command output">
      <CommandNoticeItems host={host} />
    </ul>
  );
}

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

export function CommandAnnouncer({ host }: { host: CommandHost }) {
  return (
    <div className="visually-hidden" aria-live="polite" aria-atomic="true">
      {host.announcement}
    </div>
  );
}
