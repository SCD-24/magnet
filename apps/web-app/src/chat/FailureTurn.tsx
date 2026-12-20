import { formatHandle } from './handle';
import { FailureCard } from './PendingTurns';
import type { Turn } from './chatState';
import type { ThreadProps } from './Thread';

type Props = { turn: Turn } & Pick<
  ThreadProps,
  'agents' | 'replyAgent' | 'onRetryTurn' | 'resendDisabled' | 'agentPending'
>;

function retryLabel(turn: Turn, agent: { handle: string } | undefined, room: boolean) {
  if (!room || !agent || turn.code !== 'no_active_version') return undefined;
  return 'Retry message to ' + formatHandle(agent.handle);
}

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
