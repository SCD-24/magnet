import { useId } from 'react';
import type { NoticeAction, NoticeCard, NoticeItem, NoticeMeter } from './types';

function Meter({ meter }: { meter: NoticeMeter }) {
  return (
    <p className="command-notice-meter">
      <meter min={0} max={meter.max} value={meter.value} aria-label={meter.label} />
      <span>{meter.text}</span>
    </p>
  );
}

function Item({ item }: { item: NoticeItem }) {
  return (
    <li>
      {item.run ? (
        <button type="button" className="command-notice-link" onClick={item.run}>
          {item.label}
        </button>
      ) : (
        <span className="command-notice-label">{item.label}</span>
      )}
      {item.detail !== undefined && <span className="command-notice-detail"> {item.detail}</span>}
    </li>
  );
}

function Items({ items }: { items: readonly NoticeItem[] }) {
  return (
    <ul className="command-notice-items">
      {items.map((item, index) => (
        <Item key={index} item={item} />
      ))}
    </ul>
  );
}

interface ButtonsProps {
  actions: readonly NoticeAction[];
  titleId: string;
  onDismiss: () => void;
}

function Buttons({ actions, titleId, onDismiss }: ButtonsProps) {
  return (
    <div className="command-notice-actions">
      {actions.map((action, index) => (
        <button key={index} type="button" className="button button-sm" onClick={action.run}>
          {action.label}
        </button>
      ))}
      <button
        type="button"
        className="button button-sm"
        aria-describedby={titleId}
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}

/**
 * A command's local, dismissible output in the thread, announced politely.
 * @param props - the card, what removes it, and whether the card is its own live region.
 * @returns the card.
 */
export function CommandNotice({
  notice,
  onDismiss,
  announce = true,
}: {
  notice: NoticeCard;
  onDismiss: () => void;
  /** False when an always-present live region outside the card announces it instead. */
  announce?: boolean;
}) {
  const titleId = useId();
  const { title, body, items, actions = [], tone = 'info' } = notice;
  const role = announce ? { role: 'status' } : { role: 'group', 'aria-labelledby': titleId };
  return (
    <div className={`command-notice command-notice-${tone}`} {...role}>
      <p id={titleId} className="command-notice-title">
        {title}
      </p>
      {body !== undefined && <p className="command-notice-body">{body}</p>}
      {notice.meter && <Meter meter={notice.meter} />}
      {items && items.length > 0 && <Items items={items} />}
      <Buttons actions={actions} titleId={titleId} onDismiss={onDismiss} />
    </div>
  );
}
