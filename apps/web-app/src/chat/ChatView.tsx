import { useState, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import { ModelSection, type ModelSectionProps } from '../settings/ModelSection';
import type { StreamFactory } from '../stream';
import { AgentHeader } from './AgentHeader';
import { AgentPanel } from './AgentPanel';
import { AgentRail } from './AgentRail';
import { Composer } from './Composer';
import { formatHandle } from './handle';
import { Thread } from './Thread';
import { useAgentPanel } from './useAgentPanel';
import { useChat } from './useChat';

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
}

interface ConversationProps extends ChatViewProps {
  agent: Agent;
}

function Conversation(props: ConversationProps) {
  const { agent, agents, api, stream, newId, stepUp, onUnauthorized, resume, focus } = props;
  const chat = useChat({ agent, api, stream, newId, stepUp, onUnauthorized, resume, focus });
  const { state, posting, send, approvals } = chat;
  const handle = formatHandle(agent.handle);
  return (
    <section className="conversation" aria-label={`Conversation with ${handle}`}>
      <Thread
        turns={state.turns}
        agents={agents}
        approvals={approvals}
        focusId={focus?.approvalId}
      />
      <div className="status" aria-live="polite">
        {state.working && <p>{handle} is working…</p>}
      </div>
      <Composer busy={posting} onSend={send} />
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
  const select = (id: string): void => {
    setResume(undefined);
    setFocus(undefined);
    setSelectedId(id);
  };
  const agent = props.agents.find((candidate) => candidate.id === selectedId) ?? props.agents[0];
  return { agent, select, resume, focus };
}

interface ChatPanelProps extends ChatViewProps {
  agent: Agent;
  panel: ReturnType<typeof useAgentPanel>;
}

/** The open agent panel with the Model section of the selected agent. */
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
    </AgentPanel>
  );
}

/**
 * Agent rail, a header and the conversation of the selected agent, plus an optional agent panel.
 * Each selection starts a new thread; the panel stays open and follows the selected agent.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const { agent, select, resume, focus } = useSelection(props);
  const panel = useAgentPanel();
  return (
    <div className={panel.open ? 'chat chat-panel-open' : 'chat'}>
      <AgentRail
        agents={props.agents}
        selectedId={agent.id}
        onSelect={select}
        footer={props.railFooter}
      />
      <div className="chat-main">
        <AgentHeader agent={agent} open={panel.open} onToggle={panel.toggle} />
        <Conversation key={agent.id} {...props} agent={agent} resume={resume} focus={focus} />
      </div>
      {panel.open && <ChatPanel {...props} panel={panel} agent={agent} />}
    </div>
  );
}
