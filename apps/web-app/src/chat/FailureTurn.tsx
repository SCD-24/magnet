import { formatHandle } from './handle';
import { FailureCard } from './PendingTurns';
import type { Turn } from './chatState';
import type { ThreadProps } from './Thread';

type Props = { turn: Turn } & Pick<
  ThreadProps,
  'agents' | 'replyAgent' | 'onRetryTurn' | 'resendDisabled' | 'agentPending'
>;

/** Retry's accessible name where cards of several agents stack: it says whom the resend is for. */
function retryLabel(turn: Turn, agent: { handle: string } | undefined, room: boolean) {
  if (!room || !agent || turn.code !== 'no_active_version') return undefined;
  return 'Retry message to ' + formatHandle(agent.handle);
}

/**
 * A failed turn of the conversation as a failure card, with its Retry.
 * @param props - the turn and the thread's agents and retry handlers.
 * @returns the card.
 */
export function FailureTurn({ turn, ...props }: Props) {
  const { agents, replyAgent, onRetryTurn, resendDisabled } = props;
  const known = agents.find((candidate) => candidate.id === turn.agentId);
  return (
    <FailureCard
      kind={turn.code ?? 'unknown'}
      details={{
        reason: turn.code ?? 'unknown',
        at: turn.at,
        taskId: turn.taskId,
        eventId: turn.eventId,
        upstreamStatus: turn.upstreamStatus,
        message: turn.failureMessage,
      }}
      agent={known ?? replyAgent}
      retryLabel={retryLabel(turn, known, props.agentPending !== undefined)}
      retryCount={turn.retryCount ?? 0}
      retryDisabled={resendDisabled}
      onRetry={onRetryTurn ? () => onRetryTurn(turn.id) : undefined}
    />
  );
}
