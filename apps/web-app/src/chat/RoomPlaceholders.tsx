import { useState } from 'react';
import type { Agent } from '../api';
import type { PendingView } from './chatState';
import type { ToolProgressItem } from './chatTypes';
import { FailureCard, PendingRow } from './PendingTurns';
import type { StopPhase } from './stopState';

/** One woken agent's placeholder in a room: its own task and its own clock. */
export interface AgentPlaceholder {
  taskId: string;
  agent: Pick<Agent, 'id' | 'handle'>;
  phase: PendingView['phase'];
  /** 'paused': ISO time the user took over this agent's desktop. */
  pausedSince?: string;
  /** Set while this agent's Stop waits for the server to cancel its task. */
  stop?: StopPhase;
  /** This agent's own tool lines, in start order; absent until a tool starts. */
  tools?: ToolProgressItem[];
}

/** Props of AgentPlaceholderRow. */
interface PlaceholderRowProps {
  item: AgentPlaceholder;
  /** Stops waiting for this agent's task. */
  onCancelTask?: (taskId: string) => void;
}

/**
 * One woken agent's row while its task is pending: its own typing indicator, 'Still working…',
 * approval wait or (stalled) failure card. Only the Stop of its own task is offered; once asked
 * for, the row says 'Stopping…' until the server cancels that task.
 * @param props - the agent's placeholder and the cancel handler.
 * @returns the row.
 */
export function AgentPlaceholderRow({ item, onCancelTask }: PlaceholderRowProps) {
  const [at] = useState(() => new Date().toISOString());
  const stop = onCancelTask ? () => onCancelTask(item.taskId) : undefined;
  const { phase, pausedSince } = item;
  if (item.phase === 'stalled' && !item.stop) {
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
      pending={{ phase, retryCount: 0, stop: item.stop, pausedSince, tools: item.tools }}
      onCancel={stop}
      taskId={item.taskId}
    />
  );
}
