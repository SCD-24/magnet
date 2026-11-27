import type { AgentMarkState } from './AgentMark';
import type { PendingView } from './chatState';

/**
 * What the pending row's avatar does: waits while an approval, question or desktop hand-over holds
 * the task, works while a tool runs, otherwise thinks. A queued turn has not started: still mark.
 * @param pending - the pending turn's view; without it the agent is thinking.
 * @returns the mark state.
 */
export function pendingMarkState(pending?: PendingView): AgentMarkState | undefined {
  const phase = pending?.phase ?? 'thinking';
  if (pending?.stop || phase === 'queued' || phase === 'queued-question') return undefined;
  if (phase === 'waiting' || phase === 'question' || phase === 'paused') return 'waiting';
  return pending?.tools?.some((tool) => tool.state === 'running') ? 'working' : 'thinking';
}
