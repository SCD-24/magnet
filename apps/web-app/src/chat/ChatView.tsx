import { useState } from 'react';
import type { Agent, Api } from '../api';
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
  onUnauthorized: () => void;
}

interface ConversationProps extends ChatViewProps {
  agent: Agent;
}

function Conversation({ agent, agents, api, stream, newId, onUnauthorized }: ConversationProps) {
  const { state, posting, send } = useChat({ agent, api, stream, newId, onUnauthorized });
  const handle = formatHandle(agent.handle);
  return (
    <section className="conversation" aria-label={`Conversation with ${handle}`}>
      <Thread turns={state.turns} agents={agents} />
      <div className="status" aria-live="polite">
        {state.working && <p>{handle} is working…</p>}
      </div>
      <Composer busy={posting} onSend={send} />
    </section>
  );
}

/**
 * Agent rail plus the conversation of the selected agent; each selection starts a new thread.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const [selectedId, setSelectedId] = useState(props.agents[0].id);
  const agent = props.agents.find((candidate) => candidate.id === selectedId) ?? props.agents[0];
  return (
    <div className="chat">
      <AgentRail agents={props.agents} selectedId={agent.id} onSelect={setSelectedId} />
      <Conversation key={agent.id} {...props} agent={agent} />
    </div>
  );
}
