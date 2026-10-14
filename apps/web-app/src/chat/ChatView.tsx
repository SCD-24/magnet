import { useState } from 'react';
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
}

interface ConversationProps extends ChatViewProps {
  agent: Agent;
}

function Conversation(props: ConversationProps) {
  const { agent, agents, api, stream, newId, stepUp, onUnauthorized, resume } = props;
  const chat = useChat({ agent, api, stream, newId, stepUp, onUnauthorized, resume });
  const { state, posting, send, approvals } = chat;
  const handle = formatHandle(agent.handle);
  return (
    <section className="conversation" aria-label={`Conversation with ${handle}`}>
      <Thread turns={state.turns} agents={agents} approvals={approvals} />
      <div className="status" aria-live="polite">
        {state.working && <p>{handle} is working…</p>}
      </div>
      <Composer busy={posting} onSend={send} />
    </section>
  );
}

function initialAgentId({ agents, resume }: ChatViewProps): string {
  const resumed = agents.find((candidate) => candidate.id === resume?.agentId);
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
  const select = (id: string): void => {
    setResume(undefined);
    setSelectedId(id);
  };
  const agent = props.agents.find((candidate) => candidate.id === selectedId) ?? props.agents[0];
  return (
    <div className="chat">
      <AgentRail agents={props.agents} selectedId={agent.id} onSelect={select} />
      <Conversation key={agent.id} {...props} agent={agent} resume={resume} />
    </div>
  );
}
