import type { AgentMarkState } from './AgentMark';
import type { PendingView } from './chatState';

export function pendingMarkState(pending?: PendingView): AgentMarkState | undefined {
  const phase = pending?.phase ?? 'thinking';
  if (pending?.stop || phase === 'queued' || phase === 'queued-question') return undefined;
  if (phase === 'waiting' || phase === 'question' || phase === 'paused') return 'waiting';
  return pending?.tools?.some((tool) => tool.state === 'running') ? 'working' : 'thinking';
}
