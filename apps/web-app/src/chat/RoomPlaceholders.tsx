import { useState } from 'react';
import type { Agent } from '../api';
import type { PendingView } from './chatState';
import { FailureCard, PendingRow } from './PendingTurns';

/** One woken agent's placeholder in a room: its own task and its own clock. */
export interface AgentPlaceholder {
  taskId: string;
  agent: Pick<Agent, 'id' | 'handle'>;
  phase: PendingView['phase'];
}

/** Props of AgentPlaceholderRow. */
interface PlaceholderRowProps {
  item: AgentPlaceholder;
  /** Stops waiting for this agent's task. */
  onCancelTask?: (taskId: string) => void;
}

/**
 * One woken agent's row while its task is pending: its own typing indicator, 'Still working…',
 * approval wait or (stalled) failure card. Only the Stop of its own task is offered.
 * @param props - the agent's placeholder and the cancel handler.
 * @returns the row.
 */
export function AgentPlaceholderRow({ item, onCancelTask }: PlaceholderRowProps) {
  const [at] = useState(() => new Date().toISOString());
  const stop = onCancelTask ? () => onCancelTask(item.taskId) : undefined;
  if (item.phase === 'stalled') {
    return (
      <FailureCard
        kind="stalled"
        details={{ reason: 'stalled', at, taskId: item.taskId }}
        agent={item.agent}
        retryCount={0}
        onStop={stop}
      />
    );
  }
  return (
    <PendingRow
      agent={item.agent}
      pending={{ phase: item.phase, retryCount: 0 }}
      onCancel={stop}
      taskId={item.taskId}
    />
  );
}
