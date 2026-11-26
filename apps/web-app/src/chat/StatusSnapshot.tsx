import type { TaskStatusResponse } from '@magnet/api-contract';
import { forwardRef, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { TaskFacts } from './chatTypes';
import { useAskLock } from './useAskLock';
import {
  buildSnapshot,
  snapshotFromServer,
  STATUS_FAILED_TEXT,
  type StatusSnapshot,
} from './statusSnapshot';

/** How long a status read may take before the card says it could not get the status. */
export const STATUS_TIMEOUT_MS = 3000;

/** Shown under the card when the server refuses a read made too soon (e.g. from another tab). */
export const STATUS_TOO_SOON_TEXT = 'Status was just read. Try again in a moment.';

const HTTP_TOO_MANY_REQUESTS = 429;

/** Props of AskStatus. */
export interface AskStatusProps {
  /** What the client knows of the pending task; the button is absent without it (unless `queued`). */
  facts?: TaskFacts;
  /** The task to read from the server. */
  taskId?: string;
  /** Reads the task's status from the server; without it the snapshot is built from `facts` alone. */
  fetchStatus?: (taskId: string) => Promise<TaskStatusResponse>;
  /** The message is queued: only the server knows what runs ahead, so a failed read is an error, not a client snapshot. */
  queued?: boolean;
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
  locked: boolean;
  onRefresh: () => void;
  onDismiss: () => void;
}) {
  const { snapshot, handle, locked, onRefresh, onDismiss } = props;
  return (
    <div className="status-snapshot">
      <SnapshotText snapshot={snapshot} handle={handle} />
      <div className="status-snapshot-actions">
        <button type="button" className="pending-link" onClick={onRefresh} aria-disabled={locked}>
          Refresh
        </button>
        <button type="button" className="pending-link" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('status timeout')), STATUS_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** What one ask came to: a snapshot, or 'too soon' when the server refused a read made within its interval. */
type Taken = { snapshot: StatusSnapshot } | { tooSoon: true };

const isTooSoon = (error: unknown): boolean =>
  error instanceof ApiError && error.status === HTTP_TOO_MANY_REQUESTS;

/** The snapshot of one ask: the server's when it answers, else the client's (never while queued). */
async function takeSnapshot(props: AskStatusProps, now: () => number): Promise<Taken> {
  const { facts, taskId, fetchStatus, queued, handle } = props;
  const failed = { snapshot: { asOf: new Date(now()).toISOString(), body: STATUS_FAILED_TEXT } };
  if (fetchStatus && taskId) {
    try {
      return { snapshot: snapshotFromServer(await withTimeout(fetchStatus(taskId)), handle) };
    } catch (error) {
      if (isTooSoon(error)) return { tooSoon: true };
      if (queued || !facts) return failed;
    }
  }
  return facts ? { snapshot: buildSnapshot(facts, now()) } : failed;
}

/** What a finished ask changes: a new card, or a notice that leaves the shown card as it is. */
function outcome(taken: Taken, props: AskStatusProps, shown: boolean, now: () => number) {
  if (!('tooSoon' in taken)) return { snapshot: taken.snapshot };
  // Another tab read it a moment ago: keep what is shown. Only a running task with no card yet
  // falls back to what the client knows.
  const { facts, queued } = props;
  if (shown || queued || !facts) return { notice: STATUS_TOO_SOON_TEXT };
  return { snapshot: buildSnapshot(facts, now()) };
}

/** The snapshot and notice shown, the function that takes the next snapshot, and the lock on asking. */
function useAsk(props: AskStatusProps) {
  const { facts, taskId, fetchStatus, now = Date.now } = props;
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const [notice, setNotice] = useState<string>();
  const lock = useAskLock();
  const ask = () => {
    if (lock.locked) return;
    setNotice(undefined);
    if (!fetchStatus || taskId === undefined) {
      return setSnapshot(facts ? buildSnapshot(facts, now()) : undefined);
    }
    if (!lock.begin()) return;
    void takeSnapshot(props, now).then((taken) => {
      if (!lock.end()) return;
      const next = outcome(taken, props, snapshot !== undefined, now);
      if (next.snapshot) setSnapshot(next.snapshot);
      setNotice(next.notice);
    });
  };
  const dismiss = () => {
    setSnapshot(undefined);
    setNotice(undefined);
  };
  return { snapshot, notice, lock, ask, dismiss };
}

const AskButton = forwardRef<
  HTMLButtonElement,
  { checking: boolean; locked: boolean; onClick: () => void }
>(function AskButton({ checking, locked, onClick }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className="pending-link status-ask-button"
      onClick={onClick}
      aria-disabled={locked}
      aria-busy={checking}
    >
      {checking ? 'Checking…' : 'Ask for status'}
    </button>
  );
});

/**
 * 'Ask for status' under a pending row: a click shows a deterministic snapshot of the task in a
 * card that is not a chat message (not stored, gone on reload and when the task ends). With a
 * status reader it asks the server (`Checking…`, at most 3 s) and falls back to the events the
 * client holds, except while queued, where only the server knows the task ahead. Asking again, or
 * Refresh, replaces the card; the time is a fixed clock time, never a ticking 'x s ago'.
 * @param props - the task's facts and id, the status reader, the agent's handle and an optional clock.
 * @returns the button and, once asked, the snapshot card.
 */
export function AskStatus(props: AskStatusProps) {
  const { facts, taskId, fetchStatus, queued } = props;
  if (!facts && !(queued && fetchStatus && taskId !== undefined)) return null;
  return <AskPanel {...props} />;
}

function Notice({ text }: { text: string }) {
  return (
    <p role="status" className="status-snapshot-note">
      {text}
    </p>
  );
}

function AskPanel(props: AskStatusProps) {
  const { snapshot, notice, lock, ask, dismiss } = useAsk(props);
  const button = useRef<HTMLButtonElement>(null);
  const onDismiss = () => {
    dismiss();
    button.current?.focus();
  };
  return (
    <div className="status-ask">
      <AskButton ref={button} checking={lock.checking} locked={lock.locked} onClick={ask} />
      {snapshot && (
        <SnapshotCard
          snapshot={snapshot}
          handle={props.handle}
          locked={lock.locked}
          onRefresh={ask}
          onDismiss={onDismiss}
        />
      )}
      {notice && <Notice text={notice} />}
    </div>
  );
}
