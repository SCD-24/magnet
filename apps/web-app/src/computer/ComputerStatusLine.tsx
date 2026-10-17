import type { ComputerStatus, ComputerViewState } from '@magnet/api-contract';

/** Props of ComputerStatusLine. */
export interface ComputerStatusLineProps {
  /** Last status read; null before the first one succeeds. */
  status: ComputerStatus | null;
  /** True until the first read settles. */
  loading: boolean;
  /** True while the last read failed. */
  failed: boolean;
}

const LABELS: Record<ComputerViewState, string> = {
  asleep: 'Asleep',
  waking: 'Waking up',
  agent: 'Agent is working',
  user: 'You have control',
  offline: 'Offline',
};

function describe({ status, loading, failed }: ComputerStatusLineProps): {
  tone: string;
  text: string;
} {
  if (!status) {
    if (failed) return { tone: 'error', text: "Can't reach the computer right now" };
    return { tone: 'idle', text: loading ? 'Checking the computer' : 'Unknown' };
  }
  const label = LABELS[status.state];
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
    <p className="computer-status" data-state={tone} role="status">
      <span className="computer-status-dot" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}
