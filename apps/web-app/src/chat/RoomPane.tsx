import { PreflightCards } from '../gate/PreflightCards';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Room } from '@magnet/api-contract';
import type { RoomDetail } from '../roomsApi';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { InlineError } from '../states/InlineError';
import { ChatDropScope } from './ChatDropScope';
import { Composer, type ComposerDraft } from './Composer';
import { EmptyRoom } from './EmptyRoom';
import { agentPendings, showsWorking, workingAgentIds } from './chatState';
import { pausedTasks } from './controlPause';
import { RoomHeader, headerLead } from './RoomHeader';
import { RoomMembersControl } from './RoomMembersControl';
import { MembersSkeleton } from './RoomMembersTrigger';
import { SecretRequests } from './SecretRequestCard';
import { Thread, type ThreadProps } from './Thread';
import { readsOf } from './threadReads';
import type { AgentPlaceholder } from './RoomPlaceholders';
import { ThreadSkeleton } from './ThreadSkeleton';
import { historyProps } from './historyProps';
import { SubAgentSignals } from './TaskSubAgents';
import { askingAgentIds, waitingQuestionTaskIds } from './questions';
import { useChat } from './useChat';
import type { RailDrawer } from './useRailDrawer';
import { PickLeadPrompt } from './PickLeadPrompt';
import { needsLead } from './roomMembersModel';
import { useRoomMembership, type RoomMembership } from './useRoomMembership';
import { useRoomMembers } from './useRooms';
import { taskFacts } from './statusSnapshot';
import { withNotices } from './commands/CommandNotices';
import type { PaneLinks } from './commands/paneContext';
import type { CommandHost } from './commands/useCommandHost';
import { PaneCommandExtras, useRoomCommands, type PaneCommands } from './commands/usePaneCommands';
import { GoalChip } from './ThreadMetaBar';
import { useThreadMeta, type ThreadMeta } from './useThreadMeta';

/** Hint shown while a draft would wake nobody. */
const EVERYONE_HANDLE = 'everyone';
const MIN_FOR_EVERYONE = 2;
export const NO_WAKE_HINT = 'No one will be woken. Name an agent by handle or set a lead';
const ARCHIVED_REASON = 'This room is archived and read-only';

/** Props of RoomPane; the PaneLinks (spread in by ChatView) are what slash commands navigate with. */
export interface RoomPaneProps extends PaneLinks {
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
  /** Agents with unread replies in their 1:1 chat; their member rows show a dot. */
  unreadIds?: ReadonlySet<string>;
  /** Opens an agent's 1:1 chat (a member row was chosen). */
  onOpenAgent?: (agentId: string) => void;
  /** Opens the New agent modal (the member list has no agent left to add). */
  onNewAgent?: () => void;
  /**
   * Opens the New agent modal so that `onCreated` runs with the new agent instead of opening its
   * chat. With it, "New agent" inside the room adds the agent to the room and stays in it.
   */
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
  /** Called with the room the Platform returned after a lead change. */
  onRoomChange?: (room: Room) => void;
  /** Opens an agent's chat at a thread and message (a routine delivery's "View run"). */
  onOpenAgentChat?: ThreadProps['onOpenAgentChat'];
}

type Chat = ReturnType<typeof useChat>;

interface ConversationProps extends RoomPaneProps {
  members: Agent[];
  detail: RoomDetail;
  loaded: ReturnType<typeof useRoomMembers>;
}

/**
 * One placeholder per woken agent, created together and kept in task order; each agent's phase
 * and tool lines are its own, and an open approval of its task makes it wait on the user instead.
 */
function placeholders(chat: Chat, agents: Agent[]): AgentPlaceholder[] {
  const { approvals: list, ui } = chat.approvals.state;
  const waiting = new Set(
    list.filter((a) => (ui[a.id]?.phase ?? 'idle') !== 'resolved').map((a) => a.taskId),
  );
  const paused = pausedTasks(chat.state);
  const { questions, state } = chat;
  const asked = new Set(waitingQuestionTaskIds(questions, state.owners, state.pending));
  const asking = askingAgentIds(questions);
  return agentPendings(chat.state).flatMap((item) => {
    const agent = agents.find((candidate) => candidate.id === item.agentId);
    if (!agent) return [];
    const since = paused.get(item.taskId);
    let phase: AgentPlaceholder['phase'] = since === undefined ? item.phase : 'paused';
    if (item.phase === 'queued' && asking.has(item.agentId)) phase = 'queued-question';
    else if (asked.has(item.taskId)) phase = 'question';
    if (waiting.has(item.taskId)) phase = 'waiting';
    const pausedSince = phase === 'paused' ? since : undefined;
    const stop = chat.state.stopping?.[item.taskId];
    const facts = taskFacts(chat.state, item.taskId);
    const tools = facts.tools.length > 0 ? { tools: facts.tools } : {};
    return [{ taskId: item.taskId, agent, phase, stop, pausedSince, facts, ...tools }];
  });
}

function sendProps(active: boolean, chat: Chat) {
  return {
    onResend: active ? chat.send : undefined,
    onRetryTurn: active ? chat.retry : undefined,
    resendDisabled: chat.posting,
  };
}

type RoomThreadProps = Pick<
  ConversationProps,
  'room' | 'agents' | 'api' | 'onOpenAgentChat' | 'members' | 'onNewAgent' | 'detail'
> & {
  chat: Chat;
  membership: RoomMembership;
  /** Hands a chip's text to the composer. */
  onPick: (text: string) => void;
  /** Slash command notices, shown in the thread (or under the empty line). */
  notices: CommandHost;
  /** The new agent whose add failed, for the empty room's line. */
  failedAddId?: string | null;
};

/** The empty room: who answers, first messages, and the agents that could join. */
function RoomEmpty(props: RoomThreadProps) {
  const { room, agents, members, detail, membership } = props;
  return (
    <EmptyRoom
      roomTitle={room.title}
      archived={room.archived_at !== null}
      leadAgentId={detail.lead_agent_id}
      {...{ members, agents }}
      onPick={props.onPick}
      onAdd={membership.add}
      onNewAgent={props.onNewAgent}
      failedAddId={props.failedAddId}
    />
  );
}

function RoomThread(props: RoomThreadProps) {
  const { room, agents, api, chat, notices } = props;
  const active = room.archived_at === null;
  return (
    <Thread
      turns={chat.state.turns}
      agents={agents}
      approvals={chat.approvals}
      questions={chat.questions}
      {...historyProps(chat)}
      errorMessage="Could not load this room."
      {...sendProps(active, chat)}
      {...withNotices(notices, {
        preflight: <PreflightCards state={chat.state} />,
        empty: <RoomEmpty {...props} />,
      })}
      agentPending={placeholders(chat, agents)}
      onCancelTask={chat.cancelTask}
      onResumePause={active ? (c) => api.resumeRoomPause(room.id, c) : undefined}
      {...readsOf(api)}
      onOpenAgentChat={props.onOpenAgentChat}
    />
  );
}

/** The room's thread, told which of its tasks have sub-agents to list. */
function RoomThreadWithSubAgents(props: Parameters<typeof RoomThread>[0]) {
  return (
    <SubAgentSignals state={props.chat.state}>
      <RoomThread {...props} />
    </SubAgentSignals>
  );
}

/** The handles the composer offers: every member, plus @everyone once two or more can be woken. */
export function mentionHandles(members: Agent[]): string[] {
  const handles = members.map((member) => member.handle.replace(/^@/, ''));
  return handles.length >= MIN_FOR_EVERYONE ? [...handles, EVERYONE_HANDLE] : handles;
}

/** The room's membership changes, shared by the Members control and the "Pick a lead" prompt. */
function useMembership(props: ConversationProps): RoomMembership {
  const { agents, detail, loaded, api, onUnauthorized, onRoomChange } = props;
  const handleOf = (id: string): string => agents.find((a) => a.id === id)?.handle ?? id;
  const { setDetail, refresh } = loaded;
  return useRoomMembership({
    api,
    detail,
    setDetail,
    refresh,
    onRoomChange,
    onUnauthorized,
    handleOf,
  });
}

type WithMembership = ConversationProps & { chat: Chat; membership: RoomMembership };

function MembersControl(props: WithMembership) {
  const { room, agents, detail, chat, membership, mobile } = props;
  return (
    <RoomMembersControl
      {...{ room, detail, agents, membership, mobile }}
      workingIds={workingAgentIds(chat.state)}
      unreadIds={props.unreadIds ?? NO_UNREAD}
      onOpenAgent={(id) => props.onOpenAgent?.(id)}
      onNewAgent={props.onNewAgent}
    />
  );
}

const NO_UNREAD: ReadonlySet<string> = new Set();

function RoomComposer(
  props: ConversationProps & { chat: Chat; commands: PaneCommands; draft?: ComposerDraft },
) {
  const { room, members, chat, focusComposer, commands, draft } = props;
  const noWake = room.lead_agent_id === null && members.length === 0;
  return (
    <>
      <Composer
        commands={commands.host.composer}
        busy={chat.posting}
        onSend={chat.send}
        attachments={{ threadId: chat.threadId, onUnauthorized: props.onUnauthorized }}
        handle={room.title}
        mentionHandles={mentionHandles(members)}
        noMentionHint={noWake ? NO_WAKE_HINT : undefined}
        disabled={room.archived_at !== null}
        disabledReason={ARCHIVED_REASON}
        focusOnMount={focusComposer}
        draft={draft}
      />
      <PaneCommandExtras commands={commands} />
    </>
  );
}

/** The room's chat and its membership changes. */
function useConversation(props: ConversationProps) {
  const { room, agent, api, stream, newId, stepUp, onUnauthorized } = props;
  const target = useMemo(() => ({ id: room.id }), [room.id]);
  const chat = useChat({ agent, api, stream, newId, stepUp, onUnauthorized, room: target });
  const meta = useThreadMeta(api, chat.threadId);
  const commands = useCommands(props, chat, meta.setState);
  const { draft, pick } = useDraft();
  return { chat, membership: useMembership(props), commands, meta, draft, pick };
}

/** The room's slash commands; a room change also reloads the members it shows. */
function useCommands(props: ConversationProps, chat: Chat, onThreadState: ThreadMeta['setState']) {
  const { agents, api, members, detail, loaded, onUnauthorized } = props;
  const onRoomChange = (room: Room): void => {
    props.onRoomChange?.(room);
    loaded.refresh();
  };
  const links = props;
  return useRoomCommands({
    agents,
    api,
    onUnauthorized,
    members,
    onRoomChange,
    links,
    chat,
    room: detail,
    onThreadState,
  });
}

/** The composer draft a chip fills in; each pick gets a new nonce so the composer takes it. */
function useDraft() {
  const [draft, setDraft] = useState<ComposerDraft | undefined>();
  const pick = (text: string): void =>
    setDraft((current) => ({ text, nonce: (current?.nonce ?? 0) + 1 }));
  return { draft, pick };
}

type BodyParts = ReturnType<typeof useConversation>;

/** The conversation column: thread, prompts, status and composer, one drop scope for files. */
function RoomBody(props: ConversationProps & BodyParts & { failedAddId?: string | null }) {
  const { room, members, detail, chat, membership, commands, meta, draft, pick } = props;
  return (
    <ChatDropScope aria-label={`Room ${room.title}`}>
      <GoalChip goal={meta.state?.goal} />
      <RoomThreadWithSubAgents
        {...props}
        chat={chat}
        notices={commands.host}
        membership={membership}
        onPick={pick}
      />
      <SecretRequests {...props} state={chat.state} threadId={room.id} />
      {needsLead(detail) && <PickLeadPrompt members={members} onPick={membership.setLead} />}
      <div className="status" aria-live="polite">
        {showsWorking(chat.state) && <p>Members are working…</p>}
      </div>
      <RoomComposer {...props} chat={chat} commands={commands} draft={draft} />
    </ChatDropScope>
  );
}

/**
 * "New agent" from inside a room: the created agent joins this room and the user stays in it, with
 * the composer focused; a failed add shows in the empty room. Without `onNewAgentThen` the plain `onNewAgent` is kept. The add runs in an
 * effect, once the session lists the agent, so the announcement can name its handle; the modal
 * has handed focus back by then, and the button that opened it may be gone, so the composer takes it.
 */
function useNewAgentInRoom(props: ConversationProps, membership: RoomMembership) {
  const { agents, onNewAgentThen } = props;
  const main = useRef<HTMLDivElement>(null);
  const [joining, setJoining] = useState<string | null>(null);
  const [failedAddId, setFailedAddId] = useState<string | null>(null);
  useEffect(() => {
    if (joining === null || !agents.some((agent) => agent.id === joining)) return;
    setJoining(null);
    setFailedAddId(null);
    void membership.add([joining]).then((ids) => ids.length === 0 && setFailedAddId(joining));
    main.current?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus();
  }, [joining, agents, membership]);
  const onNewAgent = onNewAgentThen
    ? (): void => onNewAgentThen((agent) => setJoining(agent.id))
    : props.onNewAgent;
  return { main, onNewAgent, failedAddId };
}

function RoomConversation(props: ConversationProps) {
  const { room, members, detail, mobile, drawer } = props;
  const parts = useConversation(props);
  const { chat, membership } = parts;
  const { main, onNewAgent, failedAddId } = useNewAgentInRoom(props, membership);
  const shown = { ...props, onNewAgent };
  return (
    <div className="chat-main" ref={main}>
      <RoomHeader
        room={room}
        onMenu={mobile ? drawer.show : undefined}
        menuOpen={drawer.open}
        lead={headerLead(detail, members)}
        control={<MembersControl {...shown} chat={chat} membership={membership} />}
      />
      <RoomBody {...shown} {...parts} failedAddId={failedAddId} />
    </div>
  );
}

/** The agents that are members of the room. */
function useMembers(props: RoomPaneProps) {
  const { room, agents, api, onUnauthorized } = props;
  const loaded = useRoomMembers(api, room.id, onUnauthorized, room);
  const members = (loaded.detail?.members ?? [])
    .map((member) => agents.find((agent) => agent.id === member.agent_id))
    .filter((agent): agent is Agent => agent !== undefined);
  return { loaded, members };
}

/**
 * A room: its header (title and the Members control) above a conversation that reuses the thread
 * and composer, with the room id as the thread id. The composer autocompletes only members and
 * is disabled when the room is archived.
 * @param props - the room, the agents, backend, stream and layout controls.
 * @returns the room pane.
 */
export function RoomPane(props: RoomPaneProps) {
  const { room, mobile, drawer } = props;
  const { loaded, members } = useMembers(props);
  if (loaded.status === 'ready' && loaded.detail) {
    return <RoomConversation {...props} members={members} detail={loaded.detail} loaded={loaded} />;
  }
  return (
    <div className="chat-main">
      <RoomHeader
        room={room}
        onMenu={mobile ? drawer.show : undefined}
        menuOpen={drawer.open}
        control={loaded.status === 'loading' ? <MembersSkeleton /> : undefined}
      />
      {loaded.status === 'loading' && (
        <div className="conversation">
          <ThreadSkeleton />
        </div>
      )}
      {loaded.status === 'error' && (
        <InlineError message="Could not load this room." onRetry={loaded.retry} />
      )}
    </div>
  );
}
