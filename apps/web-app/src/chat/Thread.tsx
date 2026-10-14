import type { Agent } from '../api';
import type { Turn } from './chatState';
import { formatHandle } from './handle';

/** Props of Thread. */
export interface ThreadProps {
  turns: Turn[];
  agents: Agent[];
}

function authorOf(turn: Turn, agents: Agent[]): string {
  if (turn.role === 'user') return 'You';
  const agent = agents.find((candidate) => candidate.id === turn.agentId);
  return agent ? formatHandle(agent.handle) : 'Agent';
}

function TurnItem({ turn, agents }: { turn: Turn; agents: Agent[] }) {
  if (turn.role === 'error') {
    return (
      <li className="turn turn-error status-error" role="alert">
        <p className="turn-text">{turn.text}</p>
      </li>
    );
  }
  return (
    <li className={`turn turn-${turn.role}`}>
      <p className="turn-author">{authorOf(turn, agents)}</p>
      <p className="turn-text">{turn.text}</p>
    </li>
  );
}

/**
 * Plain-block list of turns; failures appear as alert entries after the turn they follow.
 * @param props - turns and the agents used to label them.
 * @returns the thread.
 */
export function Thread({ turns, agents }: ThreadProps) {
  return (
    <div className="thread">
      <ol className="thread-list" aria-label="Conversation">
        {turns.map((turn) => (
          <TurnItem key={turn.id} turn={turn} agents={agents} />
        ))}
      </ol>
    </div>
  );
}
