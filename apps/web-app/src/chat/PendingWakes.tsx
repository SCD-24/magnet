import { WAKE_FIRED_EVENT } from '@magnet/runtime-contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized, type ApiEvent, type ThreadItem } from '../api';
import type { ComputerApi, PendingWake } from '../computerApi';
import type { StreamFactory } from '../stream';
import { dayTimeOf } from './wakeTime';

/** The runtime's hold on a due wake. */
type WakeHold = NonNullable<PendingWake['hold']>;

/** Longest note shown; longer notes are cut and end with an ellipsis. */
const NOTE_MAX_CHARS = 80;
const MS_PER_SECOND = 1000;
const CANCEL_FAILED = 'Could not cancel. Try again.';
/** How often the wakes are read again, and checked for being overdue. */
const REFRESH_MS = 60_000;
const TASK_CREATED_EVENT = 'task.created';

/** Props of PendingWakes. */
export interface PendingWakesProps {
  api: Pick<ComputerApi, 'listWakes' | 'cancelWake'>;
  agentId: string;
  /** The agent's @handle, named on an overdue timer wake. */
  agentHandle: string;
  /** Every change reads the wakes again (e.g. the chat's working flag: a task started or ended). */
  refreshKey: unknown;
  onUnauthorized: () => void;
}

/** The note cut to {@link NOTE_MAX_CHARS}, as plain text. */
function shortNote(note: string): string {
  const trimmed = note.trim();
  return trimmed.length > NOTE_MAX_CHARS ? `${trimmed.slice(0, NOTE_MAX_CHARS - 1)}…` : trimmed;
}

/** Whether the wake waits on a named background program. */
function onProgram(wake: PendingWake): boolean {
  return wake.kind === 'program' && wake.program_name !== '';
}

/** 'Waiting until make exits or 3:40 PM' for a program wake, 'Waiting until 3:40 PM' for a timer. */
function waitText(wake: PendingWake, label: string): string {
  if (onProgram(wake)) {
    return `Waiting until ${wake.program_name} exits or ${label}`;
  }
  return `Waiting until ${label}`;
}

const SECS_PER_HOUR = 3600;

/** '7 h' for a hold of `secs`, rounded down to whole hours. */
function hoursText(secs: number): string {
  return `${Math.floor(secs / SECS_PER_HOUR)} h`;
}

/** ' 3:10 PM' for a task created at `epochSecs` (with the day when not today), '' when unknown. */
function taskTime(epochSecs: number, now: number): string {
  if (epochSecs <= 0) return '';
  const at = dayTimeOf(new Date(epochSecs * MS_PER_SECOND).toISOString(), now);
  return at ? ` ${at.label}` : '';
}

/**
 * What a due wake waits for, in the user's terms: the agent finishing its current task. The
 * runtime's status is free text, so only `queued` and `running` are named; anything else (or
 * nothing) reads as a plain task and never leaves a gap in the sentence.
 */
function waitingFor(agentHandle: string, hold: WakeHold, now: number): string {
  const at = taskTime(hold.task_since, now);
  if (hold.task_status === 'queued') {
    return `waiting for ${agentHandle} to get through a queued task${at && ` from${at}`}`;
  }
  const kind = hold.task_status === 'running' && at === '' ? 'a running task' : 'a task';
  return `waiting for ${agentHandle} to finish ${kind}${at && ` started at${at}`}`;
}

/**
 * The part of a due line that carries the deadline: 'Overdue since 3:40 PM', 'Wait on make timed
 * out at 3:40 PM', and for a hold that lasted `staleSecs` the time overdue too. Without a
 * readable deadline the time is left out rather than leaving a dangling 'since'.
 */
function dueLead(wake: PendingWake, label: string, staleSecs: number | undefined): string {
  const ago = staleSecs === undefined ? '' : hoursText(staleSecs);
  if (onProgram(wake)) {
    const base = `Wait on ${wake.program_name} timed out`;
    return `${base}${label && ` at ${label}`}${ago && ` (${ago} ago)`}`;
  }
  if (ago !== '') return `Overdue for ${ago}${label && ` (since ${label})`}`;
  return `Overdue${label && ` since ${label}`}`;
}

/** The parts of the line of a wake whose deadline passed. */
interface DueParts {
  /** What is overdue, since when: the part that is the deadline's `<time>`. */
  lead: string;
  /** What the wake waits for, or '' when the runtime reports no hold. */
  waiting: string;
  /** Whether the hold lasted longer than the runtime expects. */
  stale: boolean;
}

/**
 * The line of a wake whose deadline passed. It is due whatever its kind: the sweep fires a due
 * program wake as a timeout without asking whether the program still runs. It defers a due wake
 * only while its agent has a queued or running task, and only then does the line say it is
 * waiting for that agent; without a hold it is plainly overdue and the program is never claimed
 * to run.
 */
function dueParts(wake: PendingWake, label: string, now: number, agentHandle: string): DueParts {
  const { hold } = wake;
  if (!hold) return { lead: dueLead(wake, label, undefined), waiting: '', stale: false };
  return {
    lead: dueLead(wake, label, hold.stale ? hold.held_secs : undefined),
    waiting: waitingFor(agentHandle, hold, now),
    stale: hold.stale,
  };
}

/**
 * The wakes as last read, and the time to judge them overdue by. A slower earlier answer never
 * replaces a newer one.
 */
function useWakeReader({ api, agentId, onUnauthorized }: PendingWakesProps) {
  const [wakes, setWakes] = useState<PendingWake[]>([]);
  const [now, setNow] = useState(Date.now);
  const latest = useRef(0);
  const signOut = useRef(onUnauthorized);
  useEffect(() => {
    signOut.current = onUnauthorized;
  }, [onUnauthorized]);
  const reload = useCallback(async () => {
    const read = ++latest.current;
    try {
      const next = await api.listWakes(agentId);
      if (read !== latest.current) return;
      setWakes(next);
      setNow(Date.now());
    } catch (error) {
      if (isUnauthorized(error)) signOut.current();
    }
  }, [api, agentId]);
  return { wakes, now, setNow, reload };
}

/**
 * Calls `reread` every minute, on window focus and on becoming visible, and `tick` every minute.
 */
function useAutoRefresh(reread: () => void, tick: (now: number) => void): void {
  useEffect(() => {
    const timer = setInterval(() => {
      tick(Date.now());
      reread();
    }, REFRESH_MS);
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', reread);
      document.removeEventListener('visibilitychange', reread);
    };
  }, [reread, tick]);
}

/**
 * The agent's pending wakes, read on mount, on each change of `refreshKey` and as
 * {@link useAutoRefresh} says; never while the page is hidden.
 */
function usePendingWakes(props: PendingWakesProps) {
  const { wakes, now, setNow, reload } = useWakeReader(props);
  const reread = useCallback(() => {
    if (document.visibilityState !== 'hidden') void reload();
  }, [reload]);
  useEffect(() => {
    reread();
  }, [reread, props.refreshKey]);
  useAutoRefresh(reread, setNow);
  return { wakes, now, reload };
}

/** Whether a stream event says a wake of the agent fired or a task of it started. */
function concernsWakes(event: ThreadItem, agentId: string): boolean {
  const { type, payload } = event as Partial<ApiEvent>;
  if (type === WAKE_FIRED_EVENT) return payload?.['agentId'] === agentId;
  return type === TASK_CREATED_EVENT && payload?.['ownerAgentId'] === agentId;
}

/**
 * Watches a stream for events that change the agent's pending wakes, from any thread, without
 * opening a second connection.
 * @param stream - the stream factory to watch.
 * @param agentId - the agent whose wakes matter.
 * @returns the factory to subscribe with, and a count that grows with each such event.
 */
export function useWakeSignals(stream: StreamFactory, agentId: string) {
  const [signals, setSignals] = useState(0);
  const watched = useCallback<StreamFactory>(
    (handlers) =>
      stream({
        ...handlers,
        onEvent: (event) => {
          if (concernsWakes(event, agentId)) setSignals((count) => count + 1);
          handlers.onEvent(event);
        },
      }),
    [stream, agentId],
  );
  return { stream: watched, signals };
}

interface CancelButtonProps {
  wakeId: string;
  /** The button's accessible name: which wait it cancels. */
  name: string;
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
function CancelButton({ wakeId, name, cancel }: CancelButtonProps) {
  const { busy, failed, onClick } = useCancel(wakeId, cancel);
  return (
    <>
      <button
        type="button"
        className="button button-sm"
        disabled={busy}
        aria-label={name}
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
  /** Epoch milliseconds to judge the deadline against. */
  now: number;
  agentHandle: string;
  cancel: (wakeId: string) => Promise<void>;
}

/** The deadline as a time for display, or undefined when it is not a readable time. */
function deadlineOf(wake: PendingWake, now: number) {
  const ms = wake.deadline_at * MS_PER_SECOND;
  return Number.isFinite(ms) ? dayTimeOf(new Date(ms).toISOString(), now) : undefined;
}

/** The notice of a hold that lasted longer than expected: announced once, politely, when it appears. */
function StaleNotice() {
  return (
    <span>
      {' · '}
      <strong className="pending-wake-stale" role="status">
        Longer than expected.
      </strong>
    </span>
  );
}

/** One pending wake: what it waits for, its note as plain text, and its Cancel button. */
function WakeLine({ wake, now, agentHandle, cancel }: WakeLineProps) {
  const deadline = deadlineOf(wake, now);
  const label = deadline?.label ?? '';
  const note = shortNote(wake.note);
  const due = wake.deadline_at * MS_PER_SECOND <= now;
  const name = due
    ? `Cancel overdue wake${label && ` due since ${label}`}`
    : `Cancel wait until ${label}`;
  const parts = due ? dueParts(wake, label, now, agentHandle) : undefined;
  return (
    <div className={due ? 'pending-wake status-snapshot' : 'pending-wake'}>
      <time dateTime={deadline?.iso}>{parts ? parts.lead : waitText(wake, label)}</time>
      {parts?.waiting && <span> · {parts.waiting}</span>}
      {parts?.stale && <StaleNotice />}
      {note !== '' && <span> · {note}</span>}{' '}
      <CancelButton wakeId={wake.id} name={name} cancel={cancel} />
    </div>
  );
}

/**
 * The agent's pending wakes (registered with the computer tool's wake_when) as short lines above
 * the composer, each with a Cancel button. A wake past its deadline reads as due. Reads on mount,
 * on each `refreshKey` change, every minute, on window focus, on becoming visible (never while
 * hidden) and after a cancel. Notes are the agent's untrusted text: shown as plain text, cut short.
 * @param props - api, agent and its handle, refresh key and sign-out callback.
 * @returns the list, or null when nothing is pending.
 */
export function PendingWakes(props: PendingWakesProps) {
  const { wakes, now, reload } = usePendingWakes(props);
  const { api, agentHandle } = props;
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
        <WakeLine key={wake.id} {...{ wake, now, agentHandle, cancel }} />
      ))}
    </section>
  );
}
