import type { AgentChatLink } from './AgentMessageCard';
import { AgentText } from './AgentText';
import type { Turn } from './chatState';

/**
 * The text shown for a reply: a routine delivery without the 'Routine: <name>' its label shows.
 * @param turn - the agent reply.
 * @returns the text, with only an exact leading 'Routine: <name>\n\n' removed.
 */
function routineReplyText(turn: Turn): string {
  if (!turn.routine) return turn.text;
  const prefix = `Routine: ${turn.routine.name}\n\n`;
  return turn.text.startsWith(prefix) ? turn.text.slice(prefix.length) : turn.text;
}

interface RoutineLineProps {
  turn: Turn;
  /** Opens the run thread at its reply; without it the line shows no 'View run'. */
  onOpenAgentChat?: (link: AgentChatLink) => void;
}

/**
 * The 'Routine: <name>' label of a delivered routine reply and its 'View run' link.
 * @param props - the reply turn and the chat opener.
 * @returns the line, or null for a reply that is not a routine delivery.
 */
function RoutineLine({ turn, onOpenAgentChat }: RoutineLineProps) {
  const { routine, agentId } = turn;
  if (!routine) return null;
  return (
    <p className="turn-routine">
      <span>Routine: {routine.name}</span>
      {onOpenAgentChat && agentId && (
        <button
          type="button"
          className="agent-message-link"
          aria-label={`View run of routine ${routine.name}`}
          onClick={() =>
            onOpenAgentChat({
              agentId,
              threadId: routine.runThreadId,
              messageId: routine.replyEventId,
            })
          }
        >
          View run
        </button>
      )}
    </p>
  );
}

/**
 * An agent reply's routine line (on a routine delivery) and its bubble.
 * @param props - the reply turn and the chat opener of its 'View run'.
 * @returns the line and the bubble.
 */
export function AgentReplyBody(props: RoutineLineProps) {
  return (
    <>
      <RoutineLine {...props} />
      <div className="turn-bubble">
        <AgentText text={routineReplyText(props.turn)} />
      </div>
    </>
  );
}
