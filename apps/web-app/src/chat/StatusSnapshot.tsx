import { useRef, useState } from 'react';
import type { TaskFacts } from './chatTypes';
import { buildSnapshot, type StatusSnapshot } from './statusSnapshot';

/** Props of AskStatus. */
export interface AskStatusProps {
  /** What the client knows of the pending task; the button is absent without it. */
  facts?: TaskFacts;
  /** The agent's handle, for the 'Not a reply from' line. */
  handle: string;
  /** Epoch milliseconds now; tests pass a fixed clock. */
  now?: () => number;
}

function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

function SnapshotText(props: { snapshot: StatusSnapshot; handle: string }) {
  const { snapshot, handle } = props;
  return (
    <div role="status">
      <p className="status-snapshot-title">Status snapshot · as of {clockTime(snapshot.asOf)}</p>
      <p className="status-snapshot-note">
        Automatic summary of task activity. Not a reply from {handle}.
      </p>
      <p className="status-snapshot-body">{snapshot.body}</p>
    </div>
  );
}

function SnapshotCard(props: {
  snapshot: StatusSnapshot;
  handle: string;
  onRefresh: () => void;
  onDismiss: () => void;
}) {
  const { snapshot, handle, onRefresh, onDismiss } = props;
  return (
    <div className="status-snapshot">
      <SnapshotText snapshot={snapshot} handle={handle} />
      <div className="status-snapshot-actions">
        <button type="button" className="pending-link" onClick={onRefresh}>
          Refresh
        </button>
        <button type="button" className="pending-link" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

/**
 * 'Ask for status' under a pending row: a click builds a deterministic snapshot of the task from
 * events the client already holds and shows it in a card that is not a chat message (not stored,
 * gone on reload and when the task ends). Asking again, or Refresh, replaces it; the time is a
 * fixed clock time, never a ticking 'x s ago'.
 * @param props - the task's facts, the agent's handle and an optional clock.
 * @returns the button and, once asked, the snapshot card.
 */
export function AskStatus({ facts, handle, now = Date.now }: AskStatusProps) {
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const button = useRef<HTMLButtonElement>(null);
  if (!facts) return null;
  const ask = () => setSnapshot(buildSnapshot(facts, now()));
  const dismiss = () => {
    setSnapshot(undefined);
    button.current?.focus();
  };
  return (
    <div className="status-ask">
      <button ref={button} type="button" className="pending-link status-ask-button" onClick={ask}>
        Ask for status
      </button>
      {snapshot && (
        <SnapshotCard snapshot={snapshot} handle={handle} onRefresh={ask} onDismiss={dismiss} />
      )}
    </div>
  );
}
