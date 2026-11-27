import type { KeyboardEvent, Ref } from 'react';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import type { MemberView } from './roomMembersModel';
import { SAVE_FAILED_TEXT } from './useRoomMembership';

/** Props of RoomMemberRow. */
export interface RoomMemberRowProps {
  view: MemberView;
  /** Whether this row holds the roving tab stop. */
  active: boolean;
  /** Read-only: no More button. */
  readOnly: boolean;
  saving: boolean;
  /** Retry of the last failed change, if it failed. */
  retry?: () => void;
  rowRef: Ref<HTMLButtonElement>;
  moreRef: Ref<HTMLButtonElement>;
  menuOpen: boolean;
  onOpen: () => void;
  onMore: (opener: HTMLElement) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onFocus: () => void;
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <circle cx="3" cy="8" r="1.4" fill="currentColor" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
      <circle cx="13" cy="8" r="1.4" fill="currentColor" />
    </svg>
  );
}

function Subline({ view }: { view: MemberView }) {
  if (!view.working) return <span className="room-member-title">{view.title}</span>;
  return (
    <span className="room-member-working">
      <span className="visually-hidden">{view.title}, </span>
      <span className="working-dot" aria-hidden="true" />
      Working…
      {view.member.wake === 'all' && <span> · Every message</span>}
    </span>
  );
}

function RowText({ view }: { view: MemberView }) {
  return (
    <span className="room-member-text">
      <span className="room-member-line">
        <span className="room-member-handle">{formatHandle(view.agent.handle)}</span>
        {view.lead && <span className="room-member-badge">Lead</span>}
      </span>
      <Subline view={view} />
    </span>
  );
}

function RowButton(props: RoomMemberRowProps) {
  const { view, active, rowRef, onOpen, onKeyDown, onFocus } = props;
  return (
    <button
      type="button"
      ref={rowRef}
      className="room-member-row"
      tabIndex={active ? 0 : -1}
      data-member-id={view.agent.id}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
    >
      <AgentAvatar agent={view.agent} state={view.working ? 'working' : undefined} />
      <RowText view={view} />
      {view.unread && (
        <span className="room-member-unread">
          <span className="visually-hidden">unread</span>
        </span>
      )}
    </button>
  );
}

function Trailing(props: RoomMemberRowProps) {
  const { view, active, readOnly, saving, moreRef, menuOpen, onMore } = props;
  if (readOnly) return null;
  if (saving) return <span className="room-member-spinner" role="status" aria-label="Saving" />;
  const handle = formatHandle(view.agent.handle);
  return (
    <button
      type="button"
      ref={moreRef}
      className="room-member-more"
      aria-label={`More for ${handle}`}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      tabIndex={active ? 0 : -1}
      onClick={(event) => onMore(event.currentTarget)}
    >
      <MoreIcon />
    </button>
  );
}

/**
 * One member of the list: the row button that opens the agent's chat, the More button and a
 * failure line with Retry when the last change did not save.
 * @param props - the row data, its roving tab stop and handlers.
 * @returns the list item.
 */
export function RoomMemberRow(props: RoomMemberRowProps) {
  const { retry } = props;
  return (
    <li className="room-member-item">
      <div className="room-member-cell">
        <RowButton {...props} />
        <Trailing {...props} />
      </div>
      {retry && (
        <p className="room-member-failed">
          {SAVE_FAILED_TEXT}{' '}
          <button type="button" className="room-member-retry" onClick={retry}>
            Retry
          </button>
        </p>
      )}
    </li>
  );
}
