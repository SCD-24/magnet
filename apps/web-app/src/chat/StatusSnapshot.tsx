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

export const STATUS_TIMEOUT_MS = 3000;

export const STATUS_TOO_SOON_TEXT = 'Status was just read. Try again in a moment.';

const HTTP_TOO_MANY_REQUESTS = 429;

export interface AskStatusProps {
  facts?: TaskFacts;
  taskId?: string;
  fetchStatus?: (taskId: string) => Promise<TaskStatusResponse>;
  queued?: boolean;
  handle: string;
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

type Taken = { snapshot: StatusSnapshot } | { tooSoon: true };

const isTooSoon = (error: unknown): boolean =>
  error instanceof ApiError && error.status === HTTP_TOO_MANY_REQUESTS;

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

function outcome(taken: Taken, props: AskStatusProps, shown: boolean, now: () => number) {
  if (!('tooSoon' in taken)) return { snapshot: taken.snapshot };
  const { facts, queued } = props;
  if (shown || queued || !facts) return { notice: STATUS_TOO_SOON_TEXT };
  return { snapshot: buildSnapshot(facts, now()) };
}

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
