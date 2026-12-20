import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { AttachLine, EMPTY_ROOM_ATTACH } from './AttachLine';
import {
  addCandidates,
  emptyRoomView,
  EMPTY_ROOM_ADD_BUTTONS,
  EMPTY_ROOM_AVATARS,
  MIN_TEAM,
} from './emptyRoomModel';
import { formatHandle } from './handle';

export interface EmptyRoomProps {
  roomTitle: string;
  archived: boolean;
  leadAgentId: string | null;
  members: Agent[];
  agents: Agent[];
  onPick: (text: string) => void;
  onAdd: (agentIds: string[]) => Promise<string[]>;
  onNewAgent?: () => void;
  failedAddId?: string | null;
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

function focusIsIdle(area: HTMLTextAreaElement | null | undefined): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body) return true;
  return active === area && area?.value === '';
}

function useAdd(agentId: string, onAdd: EmptyRoomProps['onAdd'], track: AddTracking) {
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const click = (event: MouseEvent<HTMLButtonElement>): void => {
    const hadFocus = document.activeElement === ref.current;
    const keyboard = hadFocus && event.detail === 0;
    const area = ref.current?.closest('.conversation')?.querySelector('textarea');
    setAdding(true);
    track.onStart();
    if (hadFocus) area?.focus();
    const failed = (): void => {
      setAdding(false);
      track.onFail(agentId, keyboard && focusIsIdle(area));
    };
    onAdd([agentId]).then((ids) => {
      if (ids.length === 0) failed();
      else setAdding(false);
    }, failed);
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

interface AddTracking {
  onStart: () => void;
  onFail: (agentId: string, refocus: boolean) => void;
  onRefocused: () => void;
}

interface FailedAdd {
  agentId: string;
  refocus: boolean;
}

function NewAgentPrompt({ onNewAgent }: { onNewAgent: () => void }) {
  return (
    <div className="empty-room-add">
      <p className="empty-room-help">The new agent joins this room.</p>
      <button type="button" className="button button-primary" onClick={onNewAgent}>
        New agent
      </button>
    </div>
  );
}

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

function useFailure(small: boolean, outsideId: string | null | undefined) {
  const [failure, setFailure] = useState<FailedAdd | null>(null);
  const [cleared, setCleared] = useState<string | null>(null);
  useEffect(() => {
    if (small) return;
    setFailure(null);
    setCleared(outsideId ?? null);
  }, [small, outsideId]);
  const track: AddTracking = {
    onStart: () => {
      setFailure(null);
      setCleared(outsideId ?? null);
    },
    onFail: (agentId, refocus) => setFailure({ agentId, refocus }),
    onRefocused: () => setFailure((f) => (f ? { ...f, refocus: false } : f)),
  };
  const outside = outsideId && outsideId !== cleared ? outsideId : undefined;
  return { failure, track, failedId: failure ? failure.agentId : outside };
}

export function EmptyRoom(props: EmptyRoomProps) {
  const { roomTitle, archived, leadAgentId, members, onPick } = props;
  const view = emptyRoomView({ title: roomTitle, members, leadAgentId, archived });
  const small = view.active.length < MIN_TEAM;
  const { failure, track, failedId } = useFailure(small, props.failedAddId);
  const failed = props.agents.find((agent) => agent.id === failedId);
  return (
    <section className="empty-chat empty-room" aria-label="Empty room">
      {view.active.length > 0 && <Stack active={view.active} />}
      <h2 className="empty-chat-title empty-room-title">{view.heading}</h2>
      <p>{view.body}</p>
      <Chips chips={view.chips} onPick={onPick} />
      {small && !archived && (
        <AddShortcuts {...props} failure={failure} failed={failed} track={track} />
      )}
      {!archived && view.active.length > 0 && <AttachLine text={EMPTY_ROOM_ATTACH} />}
    </section>
  );
}
