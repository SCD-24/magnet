import type { AgentChatLink } from './AgentMessageCard';
import { AgentText } from './AgentText';
import type { Turn } from './chatState';

function routineReplyText(turn: Turn): string {
  if (!turn.routine) return turn.text;
  const prefix = `Routine: ${turn.routine.name}\n\n`;
  return turn.text.startsWith(prefix) ? turn.text.slice(prefix.length) : turn.text;
}

interface RoutineLineProps {
  turn: Turn;
  onOpenAgentChat?: (link: AgentChatLink) => void;
}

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
