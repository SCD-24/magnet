import type { Ref } from 'react';
import type { ComputerStatus, ComputerViewState } from '@magnet/api-contract';

/** Props of ComputerStatusLine. */
export interface ComputerStatusLineProps {
  /** Last status read; null before the first one succeeds. */
  status: ComputerStatus | null;
  /** True until the first read settles. */
  loading: boolean;
  /** True while the last read failed. */
  failed: boolean;
  /** True while this window drives the computer; otherwise a user hold is from another tab. */
  driving?: boolean;
  /** Receives focus when control returns by itself while focus was in the live view. */
  focusRef?: Ref<HTMLParagraphElement>;
}

const LABELS: Record<ComputerViewState, string> = {
  asleep: 'Asleep',
  waking: 'Waking up',
  agent: 'Agent is working',
  user: "You're in control in another tab",
  offline: 'Offline',
};

function describe({ status, loading, failed, driving }: ComputerStatusLineProps): {
  tone: string;
  text: string;
} {
  if (!status) {
    if (failed) return { tone: 'error', text: "Can't reach the computer right now" };
    return { tone: 'idle', text: loading ? 'Checking the computer' : 'Unknown' };
  }
  const label = status.state === 'user' && driving ? "You're in control" : LABELS[status.state];
  if (status.state === 'waking' && status.eta_seconds > 0) {
    return { tone: 'waking', text: `${label}, about ${String(status.eta_seconds)} s` };
  }
  const stale = failed ? ' (last known)' : '';
  return { tone: status.state, text: `${label}${stale}` };
}

/**
 * One line with the state of the agent's computer: asleep, waking (with the estimate), the agent
 * working, the user in control or offline. Announced politely so a change is heard once.
 * @param props - status, loading and failed flags.
 * @returns the status line.
 */
export function ComputerStatusLine(props: ComputerStatusLineProps) {
  const { tone, text } = describe(props);
  return (
    <p
      className="computer-status"
      data-state={tone}
      role="status"
      tabIndex={-1}
      ref={props.focusRef}
    >
      <span className="computer-status-dot" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}
