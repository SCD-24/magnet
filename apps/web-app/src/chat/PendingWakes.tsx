import { WAKE_FIRED_EVENT } from '@magnet/runtime-contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized, type ApiEvent, type ThreadItem } from '../api';
import type { ComputerApi, PendingWake } from '../computerApi';
import type { StreamFactory } from '../stream';
import { dayTimeOf } from './wakeTime';

type WakeHold = NonNullable<PendingWake['hold']>;

const NOTE_MAX_CHARS = 80;
const MS_PER_SECOND = 1000;
const CANCEL_FAILED = 'Could not cancel. Try again.';
const REFRESH_MS = 60_000;
const TASK_CREATED_EVENT = 'task.created';

export interface PendingWakesProps {
  api: Pick<ComputerApi, 'listWakes' | 'cancelWake'>;
  agentId: string;
  agentHandle: string;
  refreshKey: unknown;
  onUnauthorized: () => void;
}

function shortNote(note: string): string {
  const trimmed = note.trim();
  return trimmed.length > NOTE_MAX_CHARS ? `${trimmed.slice(0, NOTE_MAX_CHARS - 1)}…` : trimmed;
}

function onProgram(wake: PendingWake): boolean {
  return wake.kind === 'program' && wake.program_name !== '';
}

function waitText(wake: PendingWake, label: string): string {
  if (onProgram(wake)) {
    return `Waiting until ${wake.program_name} exits or ${label}`;
  }
  return `Waiting until ${label}`;
}

const SECS_PER_HOUR = 3600;

function hoursText(secs: number): string {
  return `${Math.floor(secs / SECS_PER_HOUR)} h`;
}

function taskTime(epochSecs: number, now: number): string {
  if (epochSecs <= 0) return '';
  const at = dayTimeOf(new Date(epochSecs * MS_PER_SECOND).toISOString(), now);
  return at ? ` ${at.label}` : '';
}

function waitingFor(agentHandle: string, hold: WakeHold, now: number): string {
  const at = taskTime(hold.task_since, now);
  if (hold.task_status === 'queued') {
    return `waiting for ${agentHandle} to get through a queued task${at && ` from${at}`}`;
  }
  const kind = hold.task_status === 'running' && at === '' ? 'a running task' : 'a task';
  return `waiting for ${agentHandle} to finish ${kind}${at && ` started at${at}`}`;
}

function dueLead(wake: PendingWake, label: string, staleSecs: number | undefined): string {
  const ago = staleSecs === undefined ? '' : hoursText(staleSecs);
  if (onProgram(wake)) {
    const base = `Wait on ${wake.program_name} timed out`;
    return `${base}${label && ` at ${label}`}${ago && ` (${ago} ago)`}`;
  }
  if (ago !== '') return `Overdue for ${ago}${label && ` (since ${label})`}`;
  return `Overdue${label && ` since ${label}`}`;
}

interface DueParts {
  lead: string;
  waiting: string;
  stale: boolean;
}

function dueParts(wake: PendingWake, label: string, now: number, agentHandle: string): DueParts {
  const { hold } = wake;
  if (!hold) return { lead: dueLead(wake, label, undefined), waiting: '', stale: false };
  return {
    lead: dueLead(wake, label, hold.stale ? hold.held_secs : undefined),
    waiting: waitingFor(agentHandle, hold, now),
    stale: hold.stale,
  };
}

function useWakeReader({ api, agentId, onUnauthorized }: PendingWakesProps) {
  const [wakes, setWakes] = useState<PendingWake[]>([]);
  const [now, setNow] = useState(Date.now);
  const latest = useRef(0);
  const hasWakes = useRef(false);
  const signOut = useRef(onUnauthorized);
  signOut.current = onUnauthorized;
  const reload = useCallback(async () => {
    const read = ++latest.current;
    try {
      const next = await api.listWakes(agentId);
      if (read !== latest.current) return;
      const had = hasWakes.current;
      hasWakes.current = next.length > 0;
      if (!had && next.length === 0) return;
      setWakes(next);
      setNow(Date.now());
    } catch (error) {
      if (isUnauthorized(error)) signOut.current();
    }
  }, [api, agentId]);
  const tickNow = useCallback((at: number) => hasWakes.current && setNow(at), []);
  return { wakes, now, tickNow, reload };
}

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

function usePendingWakes(props: PendingWakesProps) {
  const { wakes, now, tickNow, reload } = useWakeReader(props);
  const reread = useCallback(() => {
    if (document.visibilityState !== 'hidden') void reload();
  }, [reload]);
  useEffect(() => {
    reread();
  }, [reread, props.refreshKey]);
  useAutoRefresh(reread, tickNow);
  return { wakes, now, reload };
}

function concernsWakes(event: ThreadItem, agentId: string): boolean {
  const { type, payload } = event as Partial<ApiEvent>;
  if (type === WAKE_FIRED_EVENT) return payload?.['agentId'] === agentId;
  return type === TASK_CREATED_EVENT && payload?.['ownerAgentId'] === agentId;
}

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
  name: string;
  cancel: (wakeId: string) => Promise<void>;
}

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
  now: number;
  agentHandle: string;
  cancel: (wakeId: string) => Promise<void>;
}

function deadlineOf(wake: PendingWake, now: number) {
  const ms = wake.deadline_at * MS_PER_SECOND;
  return Number.isFinite(ms) ? dayTimeOf(new Date(ms).toISOString(), now) : undefined;
}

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
