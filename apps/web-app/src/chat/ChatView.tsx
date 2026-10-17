import { useState, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import { ModelSection, type ModelSectionProps } from '../settings/ModelSection';
import { NotificationsSection } from '../settings/NotificationsSection';
import type { StreamFactory } from '../stream';
import { AgentHeader } from './AgentHeader';
import { AgentPanel } from './AgentPanel';
import { AgentRail } from './AgentRail';
import { Composer, type ComposerDraft, type ComposerProps } from './Composer';
import { EmptyChat } from './EmptyChat';
import { formatHandle } from './handle';
import { PlaceholderSections } from './PlaceholderSections';
import { Thread } from './Thread';
import { useAgentPanel } from './useAgentPanel';
import { useChat, type Chat } from './useChat';
import { useRailState } from './useRailState';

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
}

interface ConversationProps extends ChatViewProps {
  agent: Agent;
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
  onPick: (text: string) => void;
}

function ConversationThread({ agent, agents, chat, focusId, onPick }: ConversationThreadProps) {
  const { state, posting, send, approvals } = chat;
  return (
    <Thread
      turns={state.turns}
      agents={agents}
      approvals={approvals}
      focusId={focusId}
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

function Conversation(props: ConversationProps) {
  const { agent, agents, api, stream, newId, stepUp, onUnauthorized, resume, focus } = props;
  const chat = useChat({ agent, api, stream, newId, stepUp, onUnauthorized, resume, focus });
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
  const [resume, setResume] = useState(props.resume);
  const [focus, setFocus] = useState(props.focus);
  const [focusComposer, setFocusComposer] = useState(props.focusComposer === true);
  const select = (id: string): void => {
    setResume(undefined);
    setFocus(undefined);
    setFocusComposer(false);
    setSelectedId(id);
  };
  const agent = props.agents.find((candidate) => candidate.id === selectedId) ?? props.agents[0];
  return { select, selected: { agent, resume, focus, focusComposer } };
}

interface ChatPanelProps extends ChatViewProps {
  agent: Agent;
  panel: ReturnType<typeof useAgentPanel>;
}

/** The open agent panel: Model and Notifications of the selected agent, then placeholders. */
function ChatPanel({ panel, agent, api, onUnauthorized, onAgentChanged }: ChatPanelProps) {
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
      <PlaceholderSections />
    </AgentPanel>
  );
}

interface SelectionControl {
  agent: Agent;
  select: (id: string) => void;
}

/** Visible rail agents plus the context-menu props for the rail. */
function useRailMenu(
  props: ChatViewProps,
  { agent, select }: SelectionControl,
  panel: ReturnType<typeof useAgentPanel>,
) {
  const { agents, stream, storageScope = DEFAULT_SCOPE } = props;
  const rail = useRailState({ agents, selectedId: agent.id, stream, scope: storageScope });
  const shown = agents.filter((a) => !rail.hiddenIds.has(a.id) || a.id === agent.id);
  const visible = shown.length > 0 ? shown : agents;
  return {
    agents: visible,
    unreadIds: rail.unreadIds,
    canHide: (id: string): boolean => visible.some((a) => a.id !== id),
    onMarkRead: rail.markRead,
    onOpenDetails: (id: string, opener: HTMLElement): void => {
      select(id);
      if (!panel.open) panel.toggle(opener);
    },
    onHide: (id: string): void => {
      const other = visible.find((a) => a.id !== id);
      if (id === agent.id && other) select(other.id);
      rail.hide(id);
    },
  };
}

/**
 * Agent rail, a header and the conversation of the selected agent, plus an optional agent panel.
 * Each selection starts a new thread; the panel stays open and follows the selected agent.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const { select, selected } = useSelection(props);
  const { agent } = selected;
  const panel = useAgentPanel();
  const railMenu = useRailMenu(props, { agent, select }, panel);
  return (
    <div className={panel.open ? 'chat chat-panel-open' : 'chat'}>
      <AgentRail {...railMenu} selectedId={agent.id} onSelect={select} footer={props.railFooter} />
      <div className="chat-main">
        <AgentHeader agent={agent} open={panel.open} onToggle={panel.toggle} />
        <Conversation key={agent.id} {...props} {...selected} />
      </div>
      {panel.open && <ChatPanel {...props} panel={panel} agent={agent} />}
    </div>
  );
}
