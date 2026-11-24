import type { TaskStatusResponse } from '@magnet/api-contract';
import { useState } from 'react';
import type { AliveStatus } from '@magnet/runtime-contracts';
import type { Agent } from '../api';
import type { PendingView } from './chatState';
import type { TaskFacts, ToolProgressItem } from './chatTypes';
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
  /** This agent's task facts, for its 'Ask for status' snapshot. */
  facts?: TaskFacts;
  /** This agent's live step status; when absent the row falls back to `facts.status`. */
  status?: AliveStatus;
}

/** Props of AgentPlaceholderRow. */
interface PlaceholderRowProps {
  item: AgentPlaceholder;
  /** Stops waiting for this agent's task. */
  onCancelTask?: (taskId: string) => void;
  /** Reads this agent's task status from the server. */
  onAskStatus?: (taskId: string) => Promise<TaskStatusResponse>;
}

function StalledRow({ item, onStop }: { item: AgentPlaceholder; onStop?: () => void }) {
  const [at] = useState(() => new Date().toISOString());
  return (
    <FailureCard
      kind="stalled"
      details={{ reason: 'stalled', at, taskId: item.taskId }}
      agent={item.agent}
      retryCount={0}
      onStop={onStop}
    />
  );
}

/**
 * One woken agent's row while its task is pending: its own typing indicator, 'Still working…',
 * approval wait or (stalled) failure card. Only the Stop of its own task is offered; once asked
 * for, the row says 'Stopping…' until the server cancels that task.
 * @param props - the agent's placeholder and the cancel handler.
 * @returns the row.
 */
export function AgentPlaceholderRow({ item, onCancelTask, onAskStatus }: PlaceholderRowProps) {
  const stop = onCancelTask ? () => onCancelTask(item.taskId) : undefined;
  if (item.phase === 'stalled' && !item.stop) return <StalledRow item={item} onStop={stop} />;
  const { phase, pausedSince, facts } = item;
  const status = item.status ?? facts?.status;
  return (
    <PendingRow
      agent={item.agent}
      pending={{
        phase,
        retryCount: 0,
        stop: item.stop,
        pausedSince,
        tools: item.tools,
        facts,
        status,
      }}
      onCancel={stop}
      taskId={item.taskId}
      onAskStatus={onAskStatus}
    />
  );
}
