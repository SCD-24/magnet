import { useEffect, useRef } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { ApprovalCard, approvalDomId } from './ApprovalCard';
import { IDLE, type Approvals } from './approvals';
import type { Turn } from './chatState';
import { formatHandle } from './handle';

/** Props of Thread. */
export interface ThreadProps {
  turns: Turn[];
  agents: Agent[];
  approvals?: Approvals;
  /** Approval to scroll to and focus once its card is rendered. */
  focusId?: string;
}

function useFocusApproval(focusId: string | undefined, approvals: Approvals | undefined): void {
  const done = useRef(false);
  const list = approvals?.state.approvals;
  useEffect(() => {
    if (focusId === undefined || done.current) return;
    const card = document.getElementById(approvalDomId(focusId));
    if (!card) return;
    done.current = true;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'center' });
    card.focus();
  }, [focusId, list]);
}

function authorOf(turn: Turn, agents: Agent[]): string {
  if (turn.role === 'user') return 'You';
  const agent = agents.find((candidate) => candidate.id === turn.agentId);
  return agent ? formatHandle(agent.handle) : 'Agent';
}

function handleOf(agentId: string, agents: Agent[]): string {
  const agent = agents.find((candidate) => candidate.id === agentId);
  return agent ? formatHandle(agent.handle) : 'the agent';
}

function turnAgent(turn: Turn, agents: Agent[]): Pick<Agent, 'id' | 'handle'> | undefined {
  if (turn.role !== 'agent') return undefined;
  const known = agents.find((candidate) => candidate.id === turn.agentId);
  if (known) return known;
  return { id: turn.agentId ?? 'unknown', handle: 'agent' };
}

function TurnItem({ turn, agents }: { turn: Turn; agents: Agent[] }) {
  if (turn.role === 'error') {
    return (
      <li className="turn turn-error status-error" role="alert">
        <p className="turn-text">{turn.text}</p>
      </li>
    );
  }
  const agent = turnAgent(turn, agents);
  return (
    <li className={`turn turn-${turn.role}`}>
      <p className="turn-author">
        {agent && <AgentAvatar agent={agent} />}
        {authorOf(turn, agents)}
      </p>
      <p className="turn-text">{turn.text}</p>
    </li>
  );
}

/**
 * Plain-block list of turns; failures appear as alert entries after the turn they follow.
 * @param props - turns and the agents used to label them.
 * @returns the thread.
 */
export function Thread({ turns, agents, approvals, focusId }: ThreadProps) {
  useFocusApproval(focusId, approvals);
  return (
    <div className="thread">
      <ol className="thread-list" aria-label="Conversation">
        {turns.map((turn) => (
          <TurnItem key={turn.id} turn={turn} agents={agents} />
        ))}
        {approvals?.state.approvals.map((approval) => (
          <ApprovalCard
            key={approval.id}
            approval={approval}
            ui={approvals.state.ui[approval.id] ?? IDLE}
            handle={handleOf(approval.agentId, agents)}
            onDecide={(approve, always) => approvals.decide(approval, approve, always)}
            onVerify={() => approvals.verify(approval)}
          />
        ))}
      </ol>
    </div>
  );
}
