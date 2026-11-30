import type { Agent } from '../api';
import { agentMessageDomId } from './AgentMessageCard';
import { AgentText } from './AgentText';
import type { Turn } from './chatTypes';
import { formatHandle } from './handle';
import { timeOf } from './turnTime';

/** Label of a side answer's card. */
export const SIDE_ANSWER_LABEL = 'Side answer';

/**
 * The answer to a side question (`/btw`): a card set apart from the thread's replies.
 * @param props - the side answer turn and the agents that name its author.
 * @returns the list item.
 */
export function SideAnswerTurn({ turn, agents }: { turn: Turn; agents: Agent[] }) {
  const agent = agents.find((candidate) => candidate.id === turn.agentId);
  const name = agent ? formatHandle(agent.handle) : 'Agent';
  const time = timeOf(turn.at);
  return (
    <li className="turn turn-side" id={agentMessageDomId(turn.id)} tabIndex={-1}>
      <section className="side-answer" aria-label={`${SIDE_ANSWER_LABEL} from ${name}`}>
        <p className="side-answer-label">
          <span>{SIDE_ANSWER_LABEL}</span> <span className="side-answer-author">{name}</span>
          {time && (
            <time className="turn-time" dateTime={time.iso}>
              {time.label}
            </time>
          )}
        </p>
        <AgentText text={turn.text} />
      </section>
    </li>
  );
}
