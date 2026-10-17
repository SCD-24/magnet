import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import { ModelSection, type ModelSectionProps } from '../settings/ModelSection';
import { NotificationsSection } from '../settings/NotificationsSection';
import type { StreamFactory } from '../stream';
import { AgentHeader } from './AgentHeader';
import { AgentPanel } from './AgentPanel';
import type { AgentChatLink } from './AgentMessageCard';
import { AgentRail } from './AgentRail';
import { MOBILE_QUERY } from './breakpoints';
import { Composer, type ComposerDraft, type ComposerProps } from './Composer';
import { EmptyChat } from './EmptyChat';
import { formatHandle } from './handle';
import { PlaceholderSections } from './PlaceholderSections';
import { RailDrawer } from './RailDrawer';
import { Thread } from './Thread';
import { useAgentPanel } from './useAgentPanel';
import { useChat, type Chat, type ChatDeps, type ReopenTarget } from './useChat';
import { useMediaQuery } from './useMediaQuery';
import { useRailDrawer, type RailDrawer as RailDrawerState } from './useRailDrawer';
import { useRailState } from './useRailState';
import { WorkingLine, workingStatuses, type WorkingStatus } from './WorkingStatus';

const DEFAULT_SCOPE = 'default';

/** Props of ChatView. */
export interface ChatViewProps {
  agents: Agent[];
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Step-up state from the redirect; the first conversation reopens that thread. */
  resume?: StepUpState;
  /** Deep-linked approval to open and focus. */
  focus?: StepUpState;
  /** Rendered at the bottom of the agent rail. */
  railFooter?: ReactNode;
  /** Called with an agent's pin after a model save, a stale conflict or a refetch. */
  onAgentChanged?: ModelSectionProps['onAgentChanged'];
  /**
   * Focus the first conversation's composer when the view mounts. One-shot: picking another agent
   * does not move focus.
   */
  focusComposer?: boolean;
  /** Whose hidden/unread rail preferences to use (the username); defaults to 'default'. */
  storageScope?: string;
  /** Opens the New agent modal; shows the '+ New agent' button at the top of the rail. */
  onNewAgent?: () => void;
  /** Opens the Shared files view; adds a 'Shared files' rail item and a link in the agent panel. */
  onOpenSharedFiles?: () => void;
  /**
   * Agent to open with the composer focused. A new nonce re-applies the request; the value present
   * at mount is ignored (the first conversation follows focusComposer instead).
   */
  openAgent?: { id: string; nonce: number };
}

interface ConversationProps extends ChatViewProps {
  agent: Agent;
  /** Thread and message opened from a card's 'View @recipient's chat'. */
  reopen?: ReopenTarget;
  onOpenAgentChat: (link: AgentChatLink) => void;
}

function useDraft() {
  const [draft, setDraft] = useState<ComposerDraft | undefined>();
  const pick = (text: string): void =>
    setDraft((current) => ({ text, nonce: (current?.nonce ?? 0) + 1 }));
  return { draft, pick };
}

interface ConversationThreadProps {
  agent: Agent;
  agents: Agent[];
  chat: Chat;
  focusId?: string;
  focusMessageId?: string;
  onOpenAgentChat: (link: AgentChatLink) => void;
  onPick: (text: string) => void;
}

function ConversationThread(props: ConversationThreadProps) {
  const { agent, agents, chat, focusId, onPick } = props;
  const { state, posting, send, approvals } = chat;
  return (
    <Thread
      turns={state.turns}
      agents={agents}
      approvals={approvals}
      focusId={focusId}
      focusMessageId={props.focusMessageId}
      onOpenAgentChat={props.onOpenAgentChat}
      status={chat.history === 'idle' ? 'ready' : chat.history}
      onRetry={chat.retryHistory}
      errorMessage="Could not load this conversation."
      streaming={state.working ? agent : undefined}
      onResend={send}
      resendDisabled={posting}
      empty={<EmptyChat agent={agent} onPick={onPick} />}
    />
  );
}

interface FooterProps {
  working: boolean;
  composer: ComposerProps;
}

function ConversationFooter({ working, composer }: FooterProps) {
  return (
    <>
      <div className="status" aria-live="polite">
        {working && <p>{composer.handle} is working…</p>}
      </div>
      <Composer {...composer} />
    </>
  );
}

function chatDeps(props: ConversationProps): ChatDeps {
  const { agent, api, stream, newId, stepUp, onUnauthorized, resume, focus, reopen } = props;
  return { agent, api, stream, newId, stepUp, onUnauthorized, resume, focus, reopen };
}

function Conversation(props: ConversationProps) {
  const { agent, agents, focus, reopen } = props;
  const chat = useChat(chatDeps(props));
  const { state, posting, send } = chat;
  const { draft, pick } = useDraft();
  const handle = formatHandle(agent.handle);
  return (
    <section className="conversation" aria-label={`Conversation with ${handle}`}>
      <ConversationThread
        agent={agent}
        agents={agents}
        chat={chat}
        focusId={focus?.approvalId}
        focusMessageId={reopen?.messageId}
        onOpenAgentChat={props.onOpenAgentChat}
        onPick={pick}
      />
      <ConversationFooter
        working={state.working}
        composer={{ busy: posting, onSend: send, draft, handle, focusOnMount: props.focusComposer }}
      />
    </section>
  );
}

function initialAgentId({ agents, resume, focus }: ChatViewProps): string {
  const target = resume ?? focus;
  const resumed = agents.find((candidate) => candidate.id === target?.agentId);
  return (resumed ?? agents[0]).id;
}

function useSelection(props: ChatViewProps) {
  const [selectedId, setSelectedId] = useState(() => initialAgentId(props));
  const [target, setTarget] = useState<Pick<ChatViewProps, 'resume' | 'focus' | 'focusComposer'>>({
    resume: props.resume,
    focus: props.focus,
    focusComposer: props.focusComposer,
  });
  const [reopen, setReopen] = useState<ReopenTarget & { nonce: number }>();
  const [openedNonce, setOpenedNonce] = useState(props.openAgent?.nonce);
  const request = props.openAgent;
  if (request && request.nonce !== openedNonce && props.agents.some((a) => a.id === request.id)) {
    // Adjusting state during render avoids a frame showing the previous agent.
    setOpenedNonce(request.nonce);
    setTarget({ resume: undefined, focus: undefined, focusComposer: true });
    setReopen(undefined);
    setSelectedId(request.id);
  }
  const select = (id: string, link?: ReopenTarget): void => {
    setTarget({ resume: undefined, focus: undefined, focusComposer: false });
    setReopen((current) => link && { ...link, nonce: (current?.nonce ?? 0) + 1 });
    setSelectedId(id);
  };
  const openAgentChat = (link: AgentChatLink): void => select(link.agentId, link);
  const agent = props.agents.find((candidate) => candidate.id === selectedId) ?? props.agents[0];
  return { select, openAgentChat, agent, selected: { agent, ...target, reopen } };
}

interface ChatPanelProps extends ChatViewProps {
  agent: Agent;
  panel: ReturnType<typeof useAgentPanel>;
}

/** The open agent panel: Model and Notifications of the selected agent, then placeholders. */
function ChatPanel(props: ChatPanelProps) {
  const { panel, agent, api, onUnauthorized, onAgentChanged } = props;
  return (
    <AgentPanel
      agent={agent}
      narrow={panel.narrow}
      section={panel.section ?? undefined}
      onClose={panel.close}
    >
      <ModelSection
        key={agent.id}
        api={api}
        agent={agent}
        onUnauthorized={onUnauthorized}
        onAgentChanged={onAgentChanged}
      />
      <NotificationsSection api={api} agent={agent} onUnauthorized={onUnauthorized} />
      <PlaceholderSections onOpenSharedFiles={thenClose(panel.close, props.onOpenSharedFiles)} />
    </AgentPanel>
  );
}

interface SelectionControl {
  agent: Agent;
  select: (id: string) => void;
}

interface RailControls {
  panel: ReturnType<typeof useAgentPanel>;
  drawer: RailDrawerState;
}

interface RailMenuArgs {
  agent: Agent;
  select: (id: string) => void;
  visible: Agent[];
  rail: ReturnType<typeof useRailState>;
}

/** Context-menu callbacks of the rail rows. */
function railActions(
  { agent, select, visible, rail }: RailMenuArgs,
  { panel, drawer }: RailControls,
) {
  return {
    onMarkRead: rail.markRead,
    onOpenDetails: (id: string, opener: HTMLElement): void => {
      select(id);
      // On phones the drawer closes and the panel hands focus back to the menu button.
      const from = drawer.release();
      if (!panel.open) panel.toggle(from ?? opener);
    },
    onHide: (id: string): void => {
      const other = visible.find((a) => a.id !== id);
      if (id === agent.id && other) select(other.id);
      rail.hide(id);
    },
  };
}

/** Visible rail agents plus the context-menu props for the rail. */
function useRailMenu(props: ChatViewProps, selection: SelectionControl, controls: RailControls) {
  const { agent, select } = selection;
  const { agents, stream, storageScope = DEFAULT_SCOPE } = props;
  const rail = useRailState({ agents, selectedId: agent.id, stream, scope: storageScope });
  const shown = agents.filter((a) => !rail.hiddenIds.has(a.id) || a.id === agent.id);
  const visible = shown.length > 0 ? shown : agents;
  return {
    agents: visible,
    unreadIds: rail.unreadIds,
    working: workingStatuses(rail.workingFor, agents),
    canHide: (id: string): boolean => visible.some((a) => a.id !== id),
    ...railActions({ agent, select, visible, rail }, controls),
  };
}

/** Wraps `action` so `close` runs first; undefined when there is no action. */
function thenClose(close: () => unknown, action?: () => void): (() => void) | undefined {
  const run = (): void => {
    close();
    action?.();
  };
  return action && run;
}

/** Rail callbacks that also close the phone drawer. */
function drawerHandlers(
  props: ChatViewProps,
  select: (id: string) => void,
  drawer: RailDrawerState,
) {
  return {
    onSelect: (id: string): void => {
      select(id);
      if (drawer.open) drawer.close();
    },
    onNewAgent:
      props.onNewAgent &&
      (() => {
        props.onNewAgent?.();
        if (drawer.open) drawer.close();
      }),
    onSharedFiles: thenClose(drawer.release, props.onOpenSharedFiles),
  };
}

/** The agent rail, the phone drawer state and the selection handler that closes the drawer. */
function useRailLayout(props: ChatViewProps, selection: SelectionControl, controls: RailControls) {
  const { agent, select } = selection;
  const railMenu = useRailMenu(props, selection, controls);
  const { onSelect, onNewAgent, onSharedFiles } = drawerHandlers(props, select, controls.drawer);
  return {
    working: railMenu.working,
    rail: (
      <AgentRail
        {...railMenu}
        selectedId={agent.id}
        onSelect={onSelect}
        footer={props.railFooter}
        onNewAgent={onNewAgent}
        onSharedFiles={onSharedFiles}
      />
    ),
  };
}

/** The phone agent drawer around the rail while it is open. */
function DrawerSlot({ drawer, children }: { drawer: RailDrawerState; children: ReactNode }) {
  if (!drawer.open) return null;
  return (
    <RailDrawer label="Agents" onClose={drawer.close}>
      {children}
    </RailDrawer>
  );
}

interface ChatMainProps {
  agent: ComponentProps<typeof AgentHeader>['agent'];
  panel: ReturnType<typeof useAgentPanel>;
  drawer: RailDrawerState;
  mobile: boolean;
  /** Set while the agent works for another agent. */
  working?: WorkingStatus;
  /** Opens a message in the working agent's chat. */
  onOpenAgentChat: (link: AgentChatLink) => void;
  children: ReactNode;
}

/** The header of the selected agent above its conversation; on phones the header opens the drawer. */
function ChatMain(props: ChatMainProps) {
  const { agent, panel, drawer, mobile, working, onOpenAgentChat, children } = props;
  const onView = (status: WorkingStatus): void =>
    onOpenAgentChat({ agentId: agent.id, threadId: status.threadId, messageId: status.messageId });
  return (
    <div className="chat-main">
      <AgentHeader
        agent={agent}
        open={panel.open}
        onToggle={panel.toggle}
        onMenu={mobile ? drawer.show : undefined}
        menuOpen={drawer.open}
      />
      <WorkingLine status={working} onView={onView} />
      {children}
    </div>
  );
}

/** The agent panel, the phone breakpoint and the phone drawer. */
function useChatLayout() {
  const panel = useAgentPanel();
  const mobile = useMediaQuery(MOBILE_QUERY);
  const drawer = useRailDrawer(mobile);
  return { panel, mobile, drawer };
}

/**
 * Agent rail, a header and the conversation of the selected agent, plus an optional agent panel.
 * Each selection starts a new thread; the panel stays open and follows the selected agent.
 * Under 640px the rail lives in a left drawer that the header's menu button opens.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const { select, openAgentChat, selected, agent } = useSelection(props);
  const layout = useChatLayout();
  const { rail, working } = useRailLayout(props, { agent, select }, layout);
  return (
    <div className={layout.panel.open ? 'chat chat-panel-open' : 'chat'}>
      {!layout.mobile && rail}
      <ChatMain
        {...layout}
        agent={agent}
        working={working[agent.id]}
        onOpenAgentChat={openAgentChat}
      >
        <Conversation
          key={`${agent.id}:${String(selected.reopen?.nonce ?? 0)}`}
          {...props}
          {...selected}
          onOpenAgentChat={openAgentChat}
        />
      </ChatMain>
      <DrawerSlot drawer={layout.drawer}>{rail}</DrawerSlot>
      {layout.panel.open && <ChatPanel {...props} panel={layout.panel} agent={agent} />}
    </div>
  );
}
