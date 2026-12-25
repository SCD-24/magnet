import { PreflightCards } from '../gate/PreflightCards';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Room } from '@magnet/api-contract';
import type { RoomDetail } from '../roomsApi';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { InlineError } from '../states/InlineError';
import { ChatDropScope } from './ChatDropScope';
import type { ComposerDraft } from './Composer';
import { EmptyRoom } from './EmptyRoom';
import { agentPendings, showsWorking, workingAgentIds } from './chatState';
import { pausedTasks } from './controlPause';
import { RoomComposer } from './RoomComposer';
import { RoomHeader, headerLead } from './RoomHeader';
import { RoomMembersControl } from './RoomMembersControl';
import { MembersSkeleton } from './RoomMembersTrigger';
import { SecretRequests } from './SecretRequestCard';
import { Thread, type ThreadProps } from './Thread';
import { readsOf } from './threadReads';
import { withDelegates, type AgentPlaceholder, type DelegateSources } from './RoomPlaceholders';
import { ThreadSkeleton } from './ThreadSkeleton';
import { historyProps } from './historyProps';
import { SubAgentSignals } from './TaskSubAgents';
import { askingAgentIds, waitingQuestionTaskIds } from './questions';
import { useChat } from './useChat';
import type { RailDrawer } from './useRailDrawer';
import { PickLeadPrompt } from './PickLeadPrompt';
import { memberWorkingIds, needsLead } from './roomMembersModel';
import { useRoomMembership, type RoomMembership } from './useRoomMembership';
import { useRoomMembers } from './useRooms';
import { taskFacts } from './statusSnapshot';
import { withNotices } from './commands/CommandNotices';
import type { PaneLinks } from './commands/paneContext';
import type { CommandHost } from './commands/useCommandHost';
import { useRoomCommands } from './commands/usePaneCommands';
import { ThreadMetaBar } from './ThreadMetaBar';
import { useThreadMeta, type ThreadMeta } from './useThreadMeta';
import { useProviderGate } from '../onboarding/providerGate';

export { NO_WAKE_HINT, mentionHandles } from './RoomComposer';

export interface RoomPaneProps extends PaneLinks {
  room: Room;
  agents: Agent[];
  agent: Agent;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  mobile: boolean;
  drawer: RailDrawer;
  focusComposer?: boolean;
  unreadIds?: ReadonlySet<string>;
  onOpenAgent?: (agentId: string) => void;
  onNewAgent?: () => void;
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
  onRoomChange?: (room: Room) => void;
  onOpenAgentChat?: ThreadProps['onOpenAgentChat'];
  delegates?: DelegateSources;
}

type Chat = ReturnType<typeof useChat>;

interface ConversationProps extends RoomPaneProps {
  members: Agent[];
  detail: RoomDetail;
  loaded: ReturnType<typeof useRoomMembers>;
}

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

function sendProps(active: boolean, chat: Chat, gated: boolean) {
  return {
    onResend: active ? chat.send : undefined,
    onRetryTurn: active ? chat.retry : undefined,
    resendDisabled: chat.posting || gated,
  };
}

type RoomThreadProps = Pick<
  ConversationProps,
  | 'room'
  | 'agents'
  | 'api'
  | 'onUnauthorized'
  | 'onOpenAgentChat'
  | 'members'
  | 'onNewAgent'
  | 'detail'
  | 'delegates'
> & {
  chat: Chat;
  membership: RoomMembership;
  onPick: (text: string) => void;
  notices: CommandHost;
  failedAddId?: string | null;
};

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

function pendingRows({ chat, agents, delegates }: RoomThreadProps): AgentPlaceholder[] {
  return withDelegates(placeholders(chat, agents), chat.state.turns, agents, delegates);
}

function RoomThread(props: RoomThreadProps) {
  const { room, agents, api, chat, notices } = props;
  const active = room.archived_at === null;
  const gated = useProviderGate() !== null;
  return (
    <Thread
      turns={chat.state.turns}
      agents={agents}
      approvals={chat.approvals}
      questions={chat.questions}
      {...historyProps(chat)}
      errorMessage="Could not load this room."
      {...sendProps(active, chat, gated)}
      {...withNotices(notices, {
        preflight: <PreflightCards state={chat.state} onUnauthorized={props.onUnauthorized} />,
        empty: <RoomEmpty {...props} />,
      })}
      agentPending={pendingRows(props)}
      onCancelTask={chat.cancelTask}
      onResumePause={active ? (c) => api.resumeRoomPause(room.id, c) : undefined}
      {...readsOf(api)}
      onOpenAgentChat={props.onOpenAgentChat}
    />
  );
}

function RoomThreadWithSubAgents(props: Parameters<typeof RoomThread>[0]) {
  return (
    <SubAgentSignals state={props.chat.state}>
      <RoomThread {...props} />
    </SubAgentSignals>
  );
}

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
      workingIds={memberWorkingIds(workingAgentIds(chat.state), props.delegates?.workingFor)}
      unreadIds={props.unreadIds ?? NO_UNREAD}
      onOpenAgent={(id) => props.onOpenAgent?.(id)}
      onNewAgent={props.onNewAgent}
    />
  );
}

const NO_UNREAD: ReadonlySet<string> = new Set();

function useConversation(props: ConversationProps) {
  const { room, agent, api, stream, newId, stepUp, onUnauthorized } = props;
  const target = useMemo(() => ({ id: room.id }), [room.id]);
  const chat = useChat({ agent, api, stream, newId, stepUp, onUnauthorized, room: target });
  const meta = useThreadMeta(api, chat.threadId, onUnauthorized);
  const commands = useCommands(props, chat, meta.setState);
  const { draft, pick } = useDraft();
  return { chat, membership: useMembership(props), commands, meta, draft, pick };
}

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

function useDraft() {
  const [draft, setDraft] = useState<ComposerDraft | undefined>();
  const pick = (text: string): void =>
    setDraft((current) => ({ text, nonce: (current?.nonce ?? 0) + 1 }));
  return { draft, pick };
}

type BodyParts = ReturnType<typeof useConversation>;

function RoomBody(props: ConversationProps & BodyParts & { failedAddId?: string | null }) {
  const { room, members, detail, chat, membership, commands, meta, draft, pick } = props;
  return (
    <ChatDropScope aria-label={`Room ${room.title}`}>
      <ThreadMetaBar
        {...{ api: props.api, agents: props.agents, scope: 'room', threadId: chat.threadId }}
        goal={meta.state?.goal}
        working={chat.state.working}
      />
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

function useMembers(props: RoomPaneProps) {
  const { room, agents, api, onUnauthorized } = props;
  const loaded = useRoomMembers(api, room.id, onUnauthorized, room);
  const members = (loaded.detail?.members ?? [])
    .map((member) => agents.find((agent) => agent.id === member.agent_id))
    .filter((agent): agent is Agent => agent !== undefined);
  return { loaded, members };
}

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
