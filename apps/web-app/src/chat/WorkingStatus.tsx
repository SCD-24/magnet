import type { Agent } from '../api';
import { formatHandle } from './handle';
import type { WorkingFor } from './workingFor';

const UNKNOWN_SENDER = 'another agent';

/** What the UI shows for an agent that is working for another agent. */
export interface WorkingStatus {
  /** Text of the status, e.g. 'Working for @atlas'. */
  label: string;
  /** Thread of the message that started the work. */
  threadId: string;
  /** The message that started the work; target of 'View message'. */
  messageId: string;
}

/**
 * Turns the tracker's active entries into the status text shown in the rail and the header.
 * @param workingFor - active work by agent id.
 * @param agents - every known agent, used to name the senders.
 * @returns one status per working agent.
 */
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

/** Small pulsing dot; decoration only, the status text carries the meaning. */
export function WorkingDot() {
  return <span className="working-dot" aria-hidden="true" />;
}

/** Props of WorkingLine. */
export interface WorkingLineProps {
  /** Set while the agent works for another agent. */
  status?: WorkingStatus;
  /** Opens the message that started the work in the working agent's chat. */
  onView: (status: WorkingStatus) => void;
}

/**
 * The chat header status: dot, 'Working for @sender' and a link to the message that started it.
 * The live region stays mounted (empty while nobody works) so screen readers announce the change.
 * @param props - the status, when there is one, and the link callback.
 * @returns the status region.
 */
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
