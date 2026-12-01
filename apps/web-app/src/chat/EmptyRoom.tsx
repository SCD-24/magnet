import { useRef, useState } from 'react';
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

/** The add call of one button: the pending flag, and focus to the composer once the agent joined. */
function useAdd(agentId: string, onAdd: EmptyRoomProps['onAdd'], track: AddTracking) {
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const click = (): void => {
    const hadFocus = document.activeElement === ref.current;
    const area = ref.current?.closest('.conversation')?.querySelector('textarea');
    setAdding(true);
    track.onStart();
    onAdd([agentId]).then(
      (ids) => {
        // The pressed button unmounts once the agent joins: focus goes to the composer instead.
        if (hadFocus && ids.length > 0) area?.focus();
        // After a failure the button stays, so the flag is cleared; after success it unmounts.
        setAdding(false);
        if (ids.length === 0) track.onFail(agentId);
      },
      () => {
        setAdding(false);
        track.onFail(agentId);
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
  onFail: (agentId: string) => void;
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

function AddShortcuts(props: EmptyRoomProps & { failed: Agent | undefined; track: AddTracking }) {
  const candidates = addCandidates(props.agents, props.members);
  const { roomTitle: title, onAdd, onNewAgent, failed, track } = props;
  if (candidates.length === 0)
    return onNewAgent ? <NewAgentPrompt onNewAgent={onNewAgent} /> : null;
  return (
    <div className="empty-room-add">
      <p className="empty-room-help">Rooms work best with two or more agents.</p>
      <div className="empty-room-add-buttons">
        {candidates.slice(0, EMPTY_ROOM_ADD_BUTTONS).map((agent) => (
          <AddButton key={agent.id} agent={agent} title={title} onAdd={onAdd} track={track} />
        ))}
      </div>
      {failed && (
        <p className="empty-room-help">
          {"Couldn't add " + formatHandle(failed.handle) + '. Try again.'}
        </p>
      )}
    </div>
  );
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
  const [failedId, setFailedId] = useState<string | null>(null);
  const track: AddTracking = { onStart: () => setFailedId(null), onFail: setFailedId };
  const failed = props.agents.find((agent) => agent.id === failedId);
  const small = view.active.length < MIN_TEAM;
  return (
    <section className="empty-chat empty-room" aria-label="Empty room">
      {view.active.length > 0 && <Stack active={view.active} />}
      <h2 className="empty-chat-title empty-room-title">{view.heading}</h2>
      <p>{view.body}</p>
      <Chips chips={view.chips} onPick={onPick} />
      {small && !archived && <AddShortcuts {...props} failed={failed} track={track} />}
    </section>
  );
}
