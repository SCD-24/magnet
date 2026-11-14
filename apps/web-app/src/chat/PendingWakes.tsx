import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';
import type { ComputerApi, PendingWake } from '../computerApi';
import { timeOf } from './turnTime';

/** Longest note shown; longer notes are cut and end with an ellipsis. */
const NOTE_MAX_CHARS = 80;
const MS_PER_SECOND = 1000;
const CANCEL_FAILED = 'Could not cancel. Try again.';

/** Props of PendingWakes. */
export interface PendingWakesProps {
  api: Pick<ComputerApi, 'listWakes' | 'cancelWake'>;
  agentId: string;
  /** Every change reads the wakes again (e.g. the chat's working flag: a task started or ended). */
  refreshKey: unknown;
  onUnauthorized: () => void;
}

/** The note cut to {@link NOTE_MAX_CHARS}, as plain text. */
function shortNote(note: string): string {
  const trimmed = note.trim();
  return trimmed.length > NOTE_MAX_CHARS ? `${trimmed.slice(0, NOTE_MAX_CHARS - 1)}…` : trimmed;
}

/** 'Waiting until make exits or 3:40 PM' for a program wake, 'Waiting until 3:40 PM' for a timer. */
function waitText(wake: PendingWake, label: string): string {
  if (wake.kind === 'program' && wake.program_name !== '') {
    return `Waiting until ${wake.program_name} exits or ${label}`;
  }
  return `Waiting until ${label}`;
}

/** The agent's pending wakes, read on mount and on each change of `refreshKey`. */
function usePendingWakes({ api, agentId, refreshKey, onUnauthorized }: PendingWakesProps) {
  const [wakes, setWakes] = useState<PendingWake[]>([]);
  const signOut = useRef(onUnauthorized);
  useEffect(() => {
    signOut.current = onUnauthorized;
  }, [onUnauthorized]);
  const reload = useCallback(async () => {
    try {
      setWakes(await api.listWakes(agentId));
    } catch (error) {
      if (isUnauthorized(error)) signOut.current();
    }
  }, [api, agentId]);
  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);
  return { wakes, reload };
}

interface CancelButtonProps {
  wakeId: string;
  /** What the wait is for, named in the button's accessible name. */
  label: string;
  cancel: (wakeId: string) => Promise<void>;
}

/** The cancel of one wake: busy while it runs, failed (and enabled again) when it rejects. */
function useCancel(wakeId: string, cancel: CancelButtonProps['cancel']) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const onClick = (): void => {
    setBusy(true);
    setFailed(false);
    cancel(wakeId).catch(() => {
      setFailed(true);
      setBusy(false);
    });
  };
  return { busy, failed, onClick };
}

/** The Cancel button of one wake, with a short inline error when the cancel fails. */
function CancelButton({ wakeId, label, cancel }: CancelButtonProps) {
  const { busy, failed, onClick } = useCancel(wakeId, cancel);
  return (
    <>
      <button
        type="button"
        className="button button-sm"
        disabled={busy}
        aria-label={`Cancel wait until ${label}`}
        onClick={onClick}
      >
        Cancel
      </button>
      {failed && (
        <span className="status-error" role="alert">
          {' '}
          {CANCEL_FAILED}
        </span>
      )}
    </>
  );
}

interface WakeLineProps {
  wake: PendingWake;
  cancel: (wakeId: string) => Promise<void>;
}

/** One pending wake: what it waits for, its note as plain text, and its Cancel button. */
function WakeLine({ wake, cancel }: WakeLineProps) {
  const deadline = timeOf(new Date(wake.deadline_at * MS_PER_SECOND).toISOString());
  const label = deadline?.label ?? '';
  const note = shortNote(wake.note);
  return (
    <div className="pending-wake">
      <time dateTime={deadline?.iso}>{waitText(wake, label)}</time>
      {note !== '' && <span> · {note}</span>}{' '}
      <CancelButton wakeId={wake.id} label={label} cancel={cancel} />
    </div>
  );
}

/**
 * The agent's pending wakes (registered with the computer tool's wake_when) as short lines above
 * the composer, each with a Cancel button. Reads on mount, on each `refreshKey` change and after a
 * cancel. Notes are the agent's untrusted text: shown as plain text, cut short.
 * @param props - api, agent, refresh key and sign-out callback.
 * @returns the list, or null when nothing is pending.
 */
export function PendingWakes(props: PendingWakesProps) {
  const { wakes, reload } = usePendingWakes(props);
  const { api } = props;
  const cancel = useCallback(
    async (wakeId: string) => {
      await api.cancelWake(wakeId);
      await reload();
    },
    [api, reload],
  );
  if (wakes.length === 0) return null;
  return (
    <section className="status pending-wakes" aria-label="Pending wakes">
      {wakes.map((wake) => (
        <WakeLine key={wake.id} wake={wake} cancel={cancel} />
      ))}
    </section>
  );
}
