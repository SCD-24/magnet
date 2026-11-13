import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { trapTab } from '../a11y/focusTrap';
import { RoomAddAgents } from './RoomAddAgents';
import { RoomMembersList } from './RoomMembersList';
import {
  MAX_ROOM_MEMBERS,
  ROOM_MEMBERS_ID,
  type MemberAgent,
  type MemberView,
} from './roomMembersModel';
import type { RoomMembership } from './useRoomMembership';

/** Props of RoomMembersPopover. */
export interface RoomMembersPopoverProps {
  views: MemberView[];
  /** Agents that could still be added (not members, not archived). */
  candidates: MemberAgent[];
  membership: RoomMembership;
  archived: boolean;
  mobile: boolean;
  onClose: () => void;
  onNewAgent?: () => void;
  onOpenAgent: (agentId: string) => void;
}

type View = 'list' | 'add';

function Header(props: { count: number; archived: boolean; view: View; onBack: () => void }) {
  const { count, archived, view, onBack } = props;
  return (
    <div className="room-members-head">
      {view === 'add' && (
        <button type="button" className="button button-sm room-members-back" onClick={onBack}>
          Back
        </button>
      )}
      <p className="room-members-meta">
        {`Members · ${String(count)} of ${String(MAX_ROOM_MEMBERS)}`}
        {archived && <span> · Archived · read-only</span>}
      </p>
    </div>
  );
}

function SheetHeader({ onClose }: { onClose: () => void }) {
  return (
    <div className="room-members-sheet-head">
      <h3 className="room-members-sheet-title">Members</h3>
      <button type="button" className="button room-members-close" onClick={onClose}>
        Close
      </button>
    </div>
  );
}

/** Keeps Tab inside the panel while it is a modal sheet. */
function useSheetTrap(panel: RefObject<HTMLDivElement | null>, mobile: boolean): void {
  useEffect(() => {
    const el = panel.current;
    if (!mobile || !el) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Tab') trapTab(event, el);
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [panel, mobile]);
}

function Dialog(props: { mobile: boolean; onClose: () => void; children: ReactNode }) {
  const { mobile, onClose, children } = props;
  const panel = useRef<HTMLDivElement>(null);
  useSheetTrap(panel, mobile);
  return (
    <div
      ref={panel}
      id={ROOM_MEMBERS_ID}
      role="dialog"
      aria-label="Room members"
      aria-modal={mobile ? 'true' : undefined}
      className={mobile ? 'room-members-sheet' : 'room-members-popover'}
    >
      {mobile && <SheetHeader onClose={onClose} />}
      {children}
    </div>
  );
}

function Shell(props: { mobile: boolean; onClose: () => void; children: ReactNode }) {
  if (!props.mobile) return <Dialog {...props} />;
  return (
    <>
      <div className="room-members-scrim" onClick={props.onClose} aria-hidden="true" />
      <Dialog {...props} />
    </>
  );
}

interface BodyProps extends RoomMembersPopoverProps {
  view: View;
  fromAdd: boolean;
  setView: (view: View) => void;
  back: () => void;
}

function Body(props: BodyProps) {
  if (props.view === 'add') {
    return (
      <RoomAddAgents
        candidates={props.candidates}
        places={MAX_ROOM_MEMBERS - props.views.length}
        onAdd={props.membership.add}
        onBack={props.back}
      />
    );
  }
  return (
    <RoomMembersList
      {...props}
      readOnly={props.archived}
      hasCandidates={props.candidates.length > 0}
      focusAdd={props.fromAdd}
      onOpenAdd={() => props.setView('add')}
    />
  );
}

/**
 * The members dialog: the list with its row menus, or the Add agents view, in a popover on
 * desktop and a bottom sheet on phones.
 * @param props - the rows, the candidates, the membership changes and the layout.
 * @returns the dialog.
 */
export function RoomMembersPopover(props: RoomMembersPopoverProps) {
  const [view, setView] = useState<View>('list');
  const [fromAdd, setFromAdd] = useState(false);
  const back = (): void => {
    setFromAdd(true);
    setView('list');
  };
  return (
    <Shell mobile={props.mobile} onClose={props.onClose}>
      <Header count={props.views.length} archived={props.archived} view={view} onBack={back} />
      <Body {...props} {...{ view, fromAdd, setView, back }} />
    </Shell>
  );
}
