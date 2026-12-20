import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import type { AccountErasureApi, ErasureStatus } from './accountErasureApi';
import type { AuthClient, StepUpState } from './auth';

export interface ErasurePendingScreenProps {
  erasure: AccountErasureApi | undefined;
  stepUp: (state: StepUpState) => Promise<void>;
  confirmed: boolean;
  onCancelled: () => void;
  onSignOut: () => void;
}

type Cancel = 'idle' | 'working' | 'failed';

const HTTP_NOT_FOUND = 404;
const STEP_UP_FROM_CANCEL: StepUpState = { approvalId: '', cancelErasure: true };

const ENDED_STATES = ['none', 'cancelled', 'done'];
const ENDED_RELOAD_KEY = 'erasure-ended-reload';
const ENDED_RELOAD_GAP_MS = 10_000;

const GRACE_FORMAT: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
};

interface GraceDate {
  iso: string;
  text: string;
}

function graceOf(status: ErasureStatus | null): GraceDate | null {
  if (status?.graceUntil == null) return null;
  const date = new Date(status.graceUntil);
  if (Number.isNaN(date.getTime())) return null;
  return {
    iso: status.graceUntil,
    text: new Intl.DateTimeFormat(undefined, GRACE_FORMAT).format(date),
  };
}

let lastEndedReloadAt = 0;

export function resetEndedReloadGuard(): void {
  lastEndedReloadAt = 0;
}

function mayReloadForEnded(): boolean {
  const now = Date.now();
  let last = lastEndedReloadAt;
  try {
    last = Math.max(last, Number(window.sessionStorage.getItem(ENDED_RELOAD_KEY) ?? '0'));
  } catch {}
  if (now - last < ENDED_RELOAD_GAP_MS) return false;
  lastEndedReloadAt = now;
  try {
    window.sessionStorage.setItem(ENDED_RELOAD_KEY, String(now));
  } catch {}
  return true;
}

function useErasureStatus(
  erasure: AccountErasureApi | undefined,
  onEnded: () => void,
): ErasureStatus | null {
  const [status, setStatus] = useState<ErasureStatus | null>(null);
  useEffect(() => {
    let alive = true;
    void erasure?.getStatus().then(
      (s) => {
        if (!alive) return;
        setStatus(s);
        if (ENDED_STATES.includes(s.state) && mayReloadForEnded()) onEnded();
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [erasure]);
  return status;
}

function useCancel(props: ErasurePendingScreenProps): { state: Cancel; run: () => void } {
  const { erasure, stepUp, onCancelled } = props;
  const [state, setState] = useState<Cancel>('idle');
  const run = (): void => {
    if (erasure === undefined || state === 'working') return;
    setState('working');
    erasure.cancel().then(onCancelled, (error: unknown) => {
      if (error instanceof ApiError && error.code === 'step_up_required') {
        void stepUp(STEP_UP_FROM_CANCEL).catch(() => setState('failed'));
        return;
      }
      if (error instanceof ApiError && error.status === HTTP_NOT_FOUND) return onCancelled();
      setState('failed');
    });
  };
  return { state, run };
}

interface NoticeProps {
  grace: GraceDate | null;
  running: boolean;
  confirmed: boolean;
  failed: boolean;
}

function Deadline({ grace }: { grace: GraceDate | null }) {
  if (grace === null) {
    return (
      <p>
        You asked us to delete your account. Until it is deleted you cannot use the app. Cancel now
        to keep your account.
      </p>
    );
  }
  return (
    <p>
      You asked us to delete your account. You can cancel until{' '}
      <strong>
        <time dateTime={grace.iso}>{grace.text}</time>
      </strong>
      . After that, deletion can start and cannot be undone. Until then you cannot use the app.
    </p>
  );
}

function Notice({ grace, running, confirmed, failed }: NoticeProps) {
  if (running) {
    return (
      <p>
        You asked us to delete your account. Deletion has started and cannot be cancelled. You
        cannot use the app.
      </p>
    );
  }
  return (
    <>
      <Deadline grace={grace} />
      {confirmed && <p>Thanks for confirming it is you. Select Cancel deletion to finish.</p>}
      {failed && (
        <p role="alert" className="notice-error">
          Could not cancel the deletion. Try again.
        </p>
      )}
    </>
  );
}

function CancelButton({ cancel }: { cancel: { state: Cancel; run: () => void } }) {
  return (
    <button
      type="button"
      className="button button-primary"
      disabled={cancel.state === 'working'}
      onClick={cancel.run}
    >
      Cancel deletion
    </button>
  );
}

export function ErasurePendingScreen(props: ErasurePendingScreenProps) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const status = useErasureStatus(props.erasure, props.onCancelled);
  const running = status?.state === 'running';
  const cancel = useCancel(props);
  return (
    <section className="notice" aria-labelledby="account-status-title">
      <h1 id="account-status-title" ref={title} tabIndex={-1}>
        Account scheduled for deletion
      </h1>
      <Notice
        grace={graceOf(status)}
        running={running}
        confirmed={props.confirmed}
        failed={cancel.state === 'failed'}
      />
      {props.erasure !== undefined && !running && <CancelButton cancel={cancel} />}{' '}
      <button type="button" className="button" onClick={props.onSignOut}>
        Sign out
      </button>
    </section>
  );
}

export interface ErasureGateProps {
  accountErasure?: AccountErasureApi | undefined;
  auth: Pick<AuthClient, 'stepUp' | 'signOut'>;
  resume?: StepUpState | undefined;
  onRetry: () => void;
}

export function ErasureGate(props: ErasureGateProps) {
  return (
    <ErasurePendingScreen
      erasure={props.accountErasure}
      stepUp={props.auth.stepUp}
      confirmed={props.resume?.cancelErasure === true}
      onCancelled={props.onRetry}
      onSignOut={() => void props.auth.signOut()}
    />
  );
}
