import { useId, useState, type KeyboardEvent } from 'react';
import type { ApprovalOrigin } from '../api';
import { originText, readOrigin } from '../chat/OriginLine';
import { useGate } from './GateContext';

function badgeText(entries: ApprovalOrigin[]): string {
  const hosts = [...new Set(entries.map((entry) => entry.host))];
  const more = hosts.length - 1;
  return `web-based, ${hosts[0]}${more > 0 ? ` and ${String(more)} more` : ''}`;
}

function OriginTip({ id, entries }: { id: string; entries: ApprovalOrigin[] }) {
  const now = Date.now();
  return (
    <span id={id} role="tooltip" className="origin-tip">
      {entries.map((entry, index) => (
        <span key={`${entry.host}-${String(index)}`} className="origin-tip-row">
          {originText([entry], now)}
        </span>
      ))}
    </span>
  );
}

function useTip() {
  const [open, setOpen] = useState(false);
  const show = (): void => setOpen(true);
  const hide = (): void => setOpen(false);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') hide();
  };
  return { open, show, hide, onKeyDown };
}

/**
 * Where a message's content came from, as inert text: never a link and never markdown. The origins
 * show on hover and on focus; Escape hides them. Hovering the revealed text keeps it open.
 * @param props - the turn's raw origin, of unchecked shape.
 * @returns the badge, or nothing outside enforce or for no readable origin.
 */
export function OriginBadge({ origin }: { origin: unknown }) {
  const { status } = useGate();
  const { open, show, hide, onKeyDown } = useTip();
  const tipId = useId();
  const entries = status.mode === 'enforce' ? readOrigin(origin) : null;
  if (!entries || entries.length === 0) return null;
  return (
    <span className="origin-badge-wrap" onMouseEnter={show} onMouseLeave={hide}>
      <button
        type="button"
        className="origin-badge"
        aria-describedby={open ? tipId : undefined}
        onFocus={show}
        onBlur={hide}
        onKeyDown={onKeyDown}
      >
        {badgeText(entries)}
      </button>
      {open && <OriginTip id={tipId} entries={entries} />}
    </span>
  );
}
