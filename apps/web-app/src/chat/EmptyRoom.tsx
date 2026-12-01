import { useEffect, useRef, useState } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import {
  addCandidates,
  emptyRoomView,
  EMPTY_ROOM_ADD_BUTTONS,
  EMPTY_ROOM_AVATARS,
  MIN_TEAM,
} from './emptyRoomModel';
import { formatHandle } from './handle';

/** Props of EmptyRoom. */
export interface EmptyRoomProps {
  roomTitle: string;
  archived: boolean;
  leadAgentId: string | null;
  /** The room's member agents. */
  members: Agent[];
  /** Every agent; the ones not in the room are offered as "Add" buttons. */
  agents: Agent[];
  /** Hands a chip's text to the composer. Nothing is sent. */
  onPick: (text: string) => void;
  /** Adds an agent to the room; resolves with the ids that joined. */
  onAdd: (agentIds: string[]) => Promise<string[]>;
  /** Opens the New agent modal. */
  onNewAgent?: () => void;
}

function Stack({ active }: { active: Agent[] }) {
  const shown = active.slice(0, EMPTY_ROOM_AVATARS);
  const more = active.length - shown.length;
  return (
    <div className="empty-room-stack" aria-hidden="true">
      {shown.map((agent) => (
        <AgentAvatar key={agent.id} agent={agent} />
      ))}
      {more > 0 && <span className="empty-room-more">+{more}</span>}
    </div>
  );
}

function Chips({ chips, onPick }: { chips: string[]; onPick: (text: string) => void }) {
  if (chips.length === 0) return null;
  return (
    <ul className="empty-chat-prompts" aria-label="Suggested first messages">
      {chips.map((text) => (
        <li key={text}>
          <button type="button" className="prompt-chip" onClick={() => onPick(text)}>
            {text}
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The add call of one button. The membership add is optimistic, so this button unmounts at the
 * click, not when the save returns: a button that had focus hands it to the composer at once.
 * After a failure the undo mounts a new button, and `track.onFail` asks for focus on it.
 */
function useAdd(agentId: string, onAdd: EmptyRoomProps['onAdd'], track: AddTracking) {
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const click = (): void => {
    const hadFocus = document.activeElement === ref.current;
    const area = ref.current?.closest('.conversation')?.querySelector('textarea');
    setAdding(true);
    track.onStart();
    if (hadFocus) area?.focus();
    onAdd([agentId]).then(
      (ids) => {
        // After a failure the button stays, so the flag is cleared; after success it unmounts.
        setAdding(false);
        if (ids.length === 0) track.onFail(agentId, hadFocus);
      },
      () => {
        setAdding(false);
        track.onFail(agentId, hadFocus);
      },
    );
  };
  return { adding, ref, click };
}

function AddButton({ agent, title, onAdd, track }: AddProps & { agent: Agent }) {
  const { adding, ref, click } = useAdd(agent.id, onAdd, track);
  const handle = formatHandle(agent.handle);
  return (
    <button
      ref={ref}
      type="button"
      className="button"
      disabled={adding}
      aria-label={'Add ' + handle + ' to ' + title}
      onClick={click}
    >
      {adding ? 'Adding…' : 'Add ' + handle}
    </button>
  );
}

interface AddProps {
  title: string;
  onAdd: EmptyRoomProps['onAdd'];
  track: AddTracking;
}

/**
 * Tells EmptyRoom when an add starts and which agent's add failed. The failed line lives in
 * EmptyRoom, not in AddShortcuts: the optimistic add unmounts AddShortcuts and a failure mounts
 * a new one, which would lose its own state.
 */
interface AddTracking {
  onStart: () => void;
  /** `refocus`: the pressed button had focus, so the first Add button takes it back. */
  onFail: (agentId: string, refocus: boolean) => void;
  /** The buttons took the focus back: ask for it only once per failure. */
  onRefocused: () => void;
}

/** The add that failed: its agent, and whether keyboard focus should return to the buttons. */
interface FailedAdd {
  agentId: string;
  refocus: boolean;
}

function NewAgentPrompt({ onNewAgent }: { onNewAgent: () => void }) {
  return (
    <div className="empty-room-add">
      <p className="empty-room-help">You&apos;ll add the new agent to this room from Members.</p>
      <button type="button" className="button button-primary" onClick={onNewAgent}>
        New agent
      </button>
    </div>
  );
}

/** What is left unsaid by the three buttons, and the failed add, as plain lines. */
function AddNotes(props: { hidden: number; failed: Agent | undefined }) {
  const { hidden, failed } = props;
  return (
    <>
      {hidden > 0 && (
        <p className="empty-room-help">
          {hidden === 1 ? '1 more agent' : hidden + ' more agents'} can join from Members.
        </p>
      )}
      {failed && (
        <p className="empty-room-help">
          {"Couldn't add " + formatHandle(failed.handle) + '. Try again.'}
        </p>
      )}
    </>
  );
}

type ShortcutProps = EmptyRoomProps & {
  failure: FailedAdd | null;
  failed: Agent | undefined;
  track: AddTracking;
};

function AddShortcuts(props: ShortcutProps) {
  const candidates = addCandidates(props.agents, props.members);
  const { roomTitle: title, onAdd, onNewAgent, failure, failed, track } = props;
  const buttons = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!failure?.refocus) return;
    buttons.current?.querySelector('button')?.focus();
    track.onRefocused();
  }, [failure, track]);
  if (candidates.length === 0)
    return onNewAgent ? <NewAgentPrompt onNewAgent={onNewAgent} /> : null;
  return (
    <div className="empty-room-add">
      <p className="empty-room-help">Rooms work best with two or more agents.</p>
      <div className="empty-room-add-buttons" ref={buttons}>
        {candidates.slice(0, EMPTY_ROOM_ADD_BUTTONS).map((agent) => (
          <AddButton key={agent.id} agent={agent} title={title} onAdd={onAdd} track={track} />
        ))}
      </div>
      <AddNotes hidden={candidates.length - EMPTY_ROOM_ADD_BUTTONS} failed={failed} />
    </div>
  );
}

/**
 * The failed add, and the tracking handed to the buttons. A failure is forgotten once the room
 * has a team: the buttons are gone, and a later remount must not show it or take focus.
 */
function useFailure(small: boolean) {
  const [failure, setFailure] = useState<FailedAdd | null>(null);
  useEffect(() => {
    if (!small) setFailure(null);
  }, [small]);
  const track: AddTracking = {
    onStart: () => setFailure(null),
    onFail: (agentId, refocus) => setFailure({ agentId, refocus }),
    onRefocused: () => setFailure((f) => (f ? { ...f, refocus: false } : f)),
  };
  return { failure, track };
}

/**
 * Empty state of a room: who is in it, who answers a message that names no one, and first
 * messages to start from. A room with fewer than two members also offers to add an agent.
 * Picking a chip only hands its text to the caller; nothing is sent.
 * @param props - the room, its members and the agents, and the pick, add and new agent callbacks.
 * @returns the empty state.
 */
export function EmptyRoom(props: EmptyRoomProps) {
  const { roomTitle, archived, leadAgentId, members, onPick } = props;
  const view = emptyRoomView({ title: roomTitle, members, leadAgentId, archived });
  const small = view.active.length < MIN_TEAM;
  const { failure, track } = useFailure(small);
  const failed = props.agents.find((agent) => agent.id === failure?.agentId);
  return (
    <section className="empty-chat empty-room" aria-label="Empty room">
      {view.active.length > 0 && <Stack active={view.active} />}
      <h2 className="empty-chat-title empty-room-title">{view.heading}</h2>
      <p>{view.body}</p>
      <Chips chips={view.chips} onPick={onPick} />
      {small && !archived && (
        <AddShortcuts {...props} failure={failure} failed={failed} track={track} />
      )}
    </section>
  );
}
