import { useState, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { StreamFactory } from '../stream';
import { AgentRail } from './AgentRail';
import { Composer } from './Composer';
import { formatHandle } from './handle';
import { Thread } from './Thread';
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

/**
 * Agent rail plus the conversation of the selected agent; each selection starts a new thread.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const [selectedId, setSelectedId] = useState(() => initialAgentId(props));
  const [resume, setResume] = useState(props.resume);
  const [focus, setFocus] = useState(props.focus);
  const select = (id: string): void => {
    setResume(undefined);
    setFocus(undefined);
    setSelectedId(id);
  };
  const agent = props.agents.find((candidate) => candidate.id === selectedId) ?? props.agents[0];
  return (
    <div className="chat">
      <AgentRail
        agents={props.agents}
        selectedId={agent.id}
        onSelect={select}
        footer={props.railFooter}
      />
      <Conversation key={agent.id} {...props} agent={agent} resume={resume} focus={focus} />
    </div>
  );
}
