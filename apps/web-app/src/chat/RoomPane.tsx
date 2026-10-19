import { useMemo } from 'react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { InlineError } from '../states/InlineError';
import { Composer } from './Composer';
import { showsWorking } from './chatState';
import { RoomHeader } from './RoomHeader';
import { Thread } from './Thread';
import { ThreadSkeleton } from './ThreadSkeleton';
import { useChat } from './useChat';
import type { RailDrawer } from './useRailDrawer';
import { useRoomMembers } from './useRooms';

/** Hint shown while a draft would wake nobody. */
const EVERYONE_HANDLE = 'everyone';
const MIN_FOR_EVERYONE = 2;
export const NO_WAKE_HINT = 'No one will be woken. @mention an agent or set a lead';
const ARCHIVED_REASON = 'This room is archived and read-only';

/** Props of RoomPane. */
export interface RoomPaneProps {
  room: Room;
  agents: Agent[];
  /** Any known agent; required by useChat but unused for rooms. */
  agent: Agent;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  mobile: boolean;
  drawer: RailDrawer;
  focusComposer?: boolean;
}

type Chat = ReturnType<typeof useChat>;

interface ConversationProps extends RoomPaneProps {
  members: Agent[];
}

function RoomThread({
  room,
  agents,
  chat,
}: Pick<ConversationProps, 'room' | 'agents'> & { chat: Chat }) {
  return (
    <Thread
      turns={chat.state.turns}
      agents={agents}
      approvals={chat.approvals}
      status={chat.history === 'idle' ? 'ready' : chat.history}
      onRetry={chat.retryHistory}
      errorMessage="Could not load this room."
      onResend={room.archived_at === null ? chat.send : undefined}
      onRetryTurn={room.archived_at === null ? chat.retry : undefined}
      resendDisabled={chat.posting}
      empty={<p className="room-empty">No messages yet. @mention a member to start.</p>}
    />
  );
}

/** The handles the composer offers: every member, plus @everyone once two or more can be woken. */
export function mentionHandles(members: Agent[]): string[] {
  const handles = members.map((member) => member.handle.replace(/^@/, ''));
  return handles.length >= MIN_FOR_EVERYONE ? [...handles, EVERYONE_HANDLE] : handles;
}

function RoomConversation(props: ConversationProps) {
  const { room, agents, members, focusComposer } = props;
  const { agent, api, stream, newId, stepUp, onUnauthorized } = props;
  const target = useMemo(() => ({ id: room.id }), [room.id]);
  const chat = useChat({ agent, api, stream, newId, stepUp, onUnauthorized, room: target });
  const noWake = room.lead_agent_id === null && members.length === 0;
  return (
    <section className="conversation" aria-label={`Room ${room.title}`}>
      <RoomThread room={room} agents={agents} chat={chat} />
      <div className="status" aria-live="polite">
        {showsWorking(chat.state) && <p>Members are working…</p>}
      </div>
      <Composer
        busy={chat.posting}
        onSend={chat.send}
        handle={room.title}
        mentionHandles={mentionHandles(members)}
        noMentionHint={noWake ? NO_WAKE_HINT : undefined}
        disabled={room.archived_at !== null}
        disabledReason={ARCHIVED_REASON}
        focusOnMount={focusComposer}
      />
    </section>
  );
}

/** The agents that are members of the room. */
function useMembers(props: RoomPaneProps) {
  const { room, agents, api, onUnauthorized } = props;
  const loaded = useRoomMembers(api, room.id, onUnauthorized);
  const members = (loaded.detail?.members ?? [])
    .map((member) => agents.find((agent) => agent.id === member.agent_id))
    .filter((agent): agent is Agent => agent !== undefined);
  return { loaded, members };
}

/**
 * A room: its header (title, member avatars, lead) above a conversation that reuses the thread
 * and composer, with the room id as the thread id. The composer autocompletes only members and
 * is disabled when the room is archived.
 * @param props - the room, the agents, backend, stream and layout controls.
 * @returns the room pane.
 */
export function RoomPane(props: RoomPaneProps) {
  const { room, mobile, drawer } = props;
  const { loaded, members } = useMembers(props);
  return (
    <div className="chat-main">
      <RoomHeader
        room={room}
        members={members}
        onMenu={mobile ? drawer.show : undefined}
        menuOpen={drawer.open}
      />
      {loaded.status === 'loading' && (
        <div className="conversation">
          <ThreadSkeleton />
        </div>
      )}
      {loaded.status === 'error' && (
        <InlineError message="Could not load this room." onRetry={loaded.retry} />
      )}
      {loaded.status === 'ready' && <RoomConversation {...props} members={members} />}
    </div>
  );
}
