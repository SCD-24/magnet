import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { MenuCloseReason } from './AgentContextMenu';
import { RoomMemberMenu } from './RoomMemberMenu';
import { RoomMemberRow } from './RoomMemberRow';
import { MAX_ROOM_MEMBERS, type MemberView } from './roomMembersModel';
import { MEMBER_LIMIT_NOTICE, type RoomMembership } from './useRoomMembership';

const MENU_WIDTH = 220;
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;
const CAP_ID = 'room-members-cap';

/** Props of RoomMembersList. */
export interface RoomMembersListProps {
  views: MemberView[];
  membership: RoomMembership;
  readOnly: boolean;
  /** Whether some agent could still be added. */
  hasCandidates: boolean;
  /** Focus "+ Add agents" on mount (coming back from the add view) instead of the first row. */
  focusAdd: boolean;
  onOpenAdd: () => void;
  onNewAgent?: () => void;
  onOpenAgent: (agentId: string) => void;
  /** Phone layout: the row menu opens as a sheet. */
  mobile: boolean;
}

interface MenuState {
  agentId: string;
  x: number;
  y: number;
}

type Elements = Map<string, HTMLButtonElement | null>;

function menuPosition(opener: HTMLElement): { x: number; y: number } {
  const rect = opener.getBoundingClientRect();
  return { x: Math.max(VIEWPORT_MARGIN, rect.right - MENU_WIDTH), y: rect.bottom + MENU_GAP };
}

/** The roving tab stop and the row and More elements, by agent id. */
function useRowFocus(views: MemberView[]) {
  const [activeId, setActiveId] = useState(views[0]?.agent.id ?? '');
  const rows = useRef<Elements>(new Map());
  const mores = useRef<Elements>(new Map());
  const known = views.some((view) => view.agent.id === activeId);
  const current = known ? activeId : (views[0]?.agent.id ?? '');
  const move = (from: string, step: number): void => {
    const index = views.findIndex((view) => view.agent.id === from);
    const target = views[(index + step + views.length) % views.length];
    if (target) rows.current.get(target.agent.id)?.focus();
  };
  return { current, setActiveId, rows, mores, move };
}

type RowFocus = ReturnType<typeof useRowFocus>;

function rowKeys(focus: RowFocus, agentId: string) {
  return (event: KeyboardEvent<HTMLButtonElement>): void => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key] ?? 0;
    if (step === 0) return;
    event.preventDefault();
    focus.move(agentId, step);
  };
}

/** Puts focus back after the row menu closes: on its More button, else on a row that is left. */
function restoreFocus(focus: RowFocus, agentId: string, reason: MenuCloseReason): void {
  if (reason === 'outside') return;
  const more = focus.mores.current.get(agentId);
  if (more?.isConnected) return more.focus();
  const row = [...focus.rows.current.values()].find((el) => el?.isConnected);
  row?.focus();
}

interface FooterProps {
  readOnly: boolean;
  atCap: boolean;
  hasCandidates: boolean;
  addRef: React.RefObject<HTMLButtonElement>;
  onOpenAdd: () => void;
  onNewAgent?: () => void;
}

function EmptyFooter({ onNewAgent }: { onNewAgent?: () => void }) {
  return (
    <div className="room-members-footer">
      <p className="room-members-helper">All your agents are here</p>
      {onNewAgent && (
        <button type="button" className="button room-members-add" onClick={onNewAgent}>
          New agent
        </button>
      )}
    </div>
  );
}

function Footer(props: FooterProps) {
  const { readOnly, atCap, hasCandidates, addRef, onOpenAdd, onNewAgent } = props;
  if (readOnly) return null;
  if (!hasCandidates && !atCap) return <EmptyFooter onNewAgent={onNewAgent} />;
  const describedBy = atCap ? CAP_ID : undefined;
  return (
    <div className="room-members-footer">
      <button
        type="button"
        ref={addRef}
        className="button room-members-add"
        disabled={atCap}
        aria-describedby={describedBy}
        onClick={onOpenAdd}
      >
        + Add agents
      </button>
      {atCap && (
        <p id={CAP_ID} className="room-members-helper">
          {MEMBER_LIMIT_NOTICE}
        </p>
      )}
    </div>
  );
}

interface RowsProps extends RoomMembersListProps {
  focus: RowFocus;
  menu: MenuState | null;
  setMenu: (menu: MenuState | null) => void;
}

function Rows({ views, membership, readOnly, onOpenAgent, focus, menu, setMenu }: RowsProps) {
  return (
    <ul className="room-members-list" aria-label="Members">
      {views.map((view) => (
        <RoomMemberRow
          key={view.agent.id}
          view={view}
          active={view.agent.id === focus.current}
          readOnly={readOnly}
          saving={membership.saving.has(view.agent.id)}
          retry={membership.failed.get(view.agent.id)}
          rowRef={(el) => focus.rows.current.set(view.agent.id, el)}
          moreRef={(el) => focus.mores.current.set(view.agent.id, el)}
          menuOpen={menu?.agentId === view.agent.id}
          onOpen={() => onOpenAgent(view.agent.id)}
          onMore={(opener) => setMenu({ agentId: view.agent.id, ...menuPosition(opener) })}
          onKeyDown={rowKeys(focus, view.agent.id)}
          onFocus={() => focus.setActiveId(view.agent.id)}
        />
      ))}
    </ul>
  );
}

function RowMenu({ view, menu, membership, mobile, onClose }: RowMenuProps) {
  const id = view.agent.id;
  const menuEl = (
    <RoomMemberMenu
      view={view}
      x={menu.x}
      y={menu.y}
      onSetLead={(next) => void membership.setLead(next)}
      onToggleWake={() =>
        void membership.setWake(id, view.member.wake === 'all' ? 'mention' : 'all')
      }
      onRemove={() => void membership.remove(id)}
      onClose={onClose}
    />
  );
  return mobile ? <div className="room-menu-sheet">{menuEl}</div> : menuEl;
}

interface RowMenuProps {
  view: MemberView;
  menu: MenuState;
  membership: RoomMembership;
  mobile: boolean;
  onClose: (reason: MenuCloseReason) => void;
}

/** Moves focus on mount: to "+ Add agents" when returning from the add view, else the first row. */
function useInitialFocus(props: RoomMembersListProps, focus: RowFocus, add: RowsAddRef) {
  const { focusAdd, views } = props;
  useEffect(() => {
    const first = focus.rows.current.get(views[0]?.agent.id ?? '');
    const target = focusAdd && add.current ? add.current : first;
    target?.focus();
    // Runs once, when the list view opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

type RowsAddRef = React.RefObject<HTMLButtonElement>;

/** Row menu state and its close handler, which puts focus back. */
function useRowMenu(views: MemberView[], focus: RowFocus) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const open = views.find((view) => view.agent.id === menu?.agentId);
  const close = (reason: MenuCloseReason): void => {
    setMenu(null);
    if (open) restoreFocus(focus, open.agent.id, reason);
  };
  return { menu, setMenu, open, close };
}

/**
 * The member rows with their row menu, the inline notice and the footer that opens Add agents.
 * @param props - the rows, the membership changes and the footer actions.
 * @returns the list view of the members popover.
 */
export function RoomMembersList(props: RoomMembersListProps) {
  const { views, membership, readOnly, hasCandidates, onOpenAdd, onNewAgent, mobile } = props;
  const focus = useRowFocus(views);
  const addRef = useRef<HTMLButtonElement>(null);
  const { menu, setMenu, open, close } = useRowMenu(views, focus);
  useInitialFocus(props, focus, addRef);
  return (
    <>
      <Rows {...props} focus={focus} menu={menu} setMenu={setMenu} />
      {membership.notice && (
        <p className="room-members-notice" role="status">
          {membership.notice}
        </p>
      )}
      <Footer
        {...{ readOnly, hasCandidates, addRef, onOpenAdd, onNewAgent }}
        atCap={views.length >= MAX_ROOM_MEMBERS}
      />
      {open && menu && (
        <RowMenu view={open} menu={menu} membership={membership} mobile={mobile} onClose={close} />
      )}
    </>
  );
}
