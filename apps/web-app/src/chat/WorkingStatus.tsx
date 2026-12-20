import type { Agent } from '../api';
import { formatHandle } from './handle';
import type { WorkingFor } from './workingFor';

const UNKNOWN_SENDER = 'another agent';

export interface WorkingStatus {
  label: string;
  threadId: string;
  messageId: string;
}

export function workingStatuses(
  workingFor: Readonly<Record<string, WorkingFor>>,
  agents: readonly Agent[],
): Record<string, WorkingStatus> {
  const statuses: Record<string, WorkingStatus> = {};
  for (const [agentId, work] of Object.entries(workingFor)) {
    const sender = agents.find((candidate) => candidate.id === work.senderAgentId);
    const name = sender ? formatHandle(sender.handle) : UNKNOWN_SENDER;
    statuses[agentId] = {
      label: `Working for ${name}`,
      threadId: work.threadId,
      messageId: work.messageId,
    };
  }
  return statuses;
}

export function WorkingDot() {
  return <span className="working-dot" aria-hidden="true" />;
}

export interface WorkingLineProps {
  status?: WorkingStatus;
  onView: (status: WorkingStatus) => void;
}

export function WorkingLine({ status, onView }: WorkingLineProps) {
  return (
    <div className="chat-working-region" role="status">
      {status && (
        <div className="chat-working-line">
          <WorkingDot />
          <span className="chat-working-text">{status.label}</span>
          <button type="button" className="chat-working-link" onClick={() => onView(status)}>
            View message
          </button>
        </div>
      )}
    </div>
  );
}
