import { useId, useState } from 'react';
import type { Agent } from '../api';
import type { Turn } from './chatState';
import { formatHandle } from './handle';

/** Props of AgentMessageRow. */
export interface AgentMessageRowProps {
  turn: Turn;
  agents: Agent[];
}

const UNKNOWN_AGENT = 'an agent';

function handleOf(agentId: string | undefined, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent ? formatHandle(agent.handle) : UNKNOWN_AGENT;
}

function Chevron() {
  return (
    <svg
      className="agent-message-chevron"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function Label({ sender, recipient }: { sender: string; recipient: string }) {
  return (
    <span className="agent-message-label">
      <span className="visually-hidden">Agent message from </span>
      {sender} <span aria-hidden="true">→</span>
      <span className="visually-hidden"> to</span> {recipient}
    </span>
  );
}

/**
 * Compact, muted disclosure row for an agent-to-agent message: '@sender → @recipient', collapsed
 * by default. The message text is LLM-written and untrusted, so it is rendered as a plain text
 * node only (never markdown or HTML).
 * @param props - the agent-message turn and the agents used to label its ends.
 * @returns the row.
 */
export function AgentMessageRow({ turn, agents }: AgentMessageRowProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const sender = handleOf(turn.senderAgentId, agents);
  const recipient = handleOf(turn.recipientAgentId, agents);
  return (
    <li className="turn turn-agent-message">
      <button
        type="button"
        className="agent-message-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Chevron />
        <Label sender={sender} recipient={recipient} />
      </button>
      <p id={panelId} className="agent-message-text" hidden={!open}>
        {turn.text}
      </p>
    </li>
  );
}
