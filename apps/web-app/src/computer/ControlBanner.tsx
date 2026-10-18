import { useEffect, useMemo, useState } from 'react';

/** Which banner shows: the user drives, drives elsewhere, is asked to, is warned, or failed to hand back. */
export type BannerKind = 'driving' | 'elsewhere' | 'requested' | 'warning' | 'failed';

/** Props of ControlBanner. */
export interface ControlBannerProps {
  /** The banner to show; null leaves only the (empty) live region. */
  kind: BannerKind | null;
  /** The agent's handle with its leading @. */
  handle: string;
  /** Epoch ms at which control returns to the agent; counted down in the warning. */
  warningUntil: number;
  /** A take over or hand back is in flight. */
  pending: boolean;
  onTakeOver: () => void;
  onHandBack: () => void;
  onControlHere: () => void;
  onStay: () => void;
  onRetry: () => void;
}

const MS_PER_SECOND = 1000;

function secondsUntil(until: number): number {
  return Math.max(0, Math.ceil((until - Date.now()) / MS_PER_SECOND));
}

/** Seconds left until `until`, re-read every second. */
function useSecondsLeft(until: number): number {
  const [seconds, setSeconds] = useState(() => secondsUntil(until));
  useEffect(() => {
    setSeconds(secondsUntil(until));
    const timer = setInterval(() => setSeconds(secondsUntil(until)), MS_PER_SECOND);
    return () => clearInterval(timer);
  }, [until]);
  return seconds;
}

interface ButtonProps {
  label: string;
  onClick: () => void;
  primary?: boolean;
  busy?: boolean;
  /** Identifies the button for focus moves. */
  action: string;
}

function BannerButton({ label, onClick, primary, busy, action }: ButtonProps) {
  return (
    <button
      type="button"
      className={primary ? 'button button-sm button-primary' : 'button button-sm'}
      data-control-action={action}
      aria-busy={busy ? 'true' : undefined}
      aria-disabled={busy ? 'true' : undefined}
      onClick={busy ? undefined : onClick}
    >
      {label}
    </button>
  );
}

/** The warning text. The countdown is hidden from the live region, which says the start once. */
function Warning({ handle, until }: { handle: string; until: number }) {
  const seconds = useSecondsLeft(until);
  const announced = useMemo(() => secondsUntil(until), [until]);
  return (
    <>
      <span className="visually-hidden">
        {`Handing back to ${handle} in ${String(announced)} seconds`}
      </span>
      <span aria-hidden="true">{`Handing back to ${handle} in ${String(seconds)} s`}</span>
    </>
  );
}

type MessageProps = Pick<ControlBannerProps, 'handle' | 'warningUntil'> & { kind: BannerKind };

function Driving({ handle }: { handle: string }) {
  return (
    <div className="control-banner-text">
      <span>
        <strong>You&apos;re in control.</strong> {handle} is paused.
      </span>
      <span className="control-banner-sub">
        {handle} stops after its current step. Shift+F12 leaves the remote keyboard.
      </span>
    </div>
  );
}

function Message({ kind, handle, warningUntil }: MessageProps) {
  if (kind === 'driving') return <Driving handle={handle} />;
  return (
    <span className="control-banner-text">
      {kind === 'elsewhere' && "You're in control in another tab."}
      {kind === 'requested' && `${handle} needs you to take over.`}
      {kind === 'warning' && <Warning handle={handle} until={warningUntil} />}
      {kind === 'failed' && "Couldn't hand back. Try again."}
    </span>
  );
}

type ActionProps = ControlBannerProps & { kind: BannerKind };

interface HandBackProps {
  pending: boolean;
  primary: boolean;
  onClick: () => void;
}

function HandBack({ pending, primary, onClick }: HandBackProps) {
  return (
    <BannerButton
      action="hand-back"
      label={pending ? 'Handing back…' : 'Hand back'}
      primary={primary}
      busy={pending}
      onClick={onClick}
    />
  );
}

/** The leading action of the two-button banners. */
function FirstAction(props: ActionProps) {
  if (props.kind === 'warning') {
    return <BannerButton action="stay" label="Stay in control" primary onClick={props.onStay} />;
  }
  return (
    <BannerButton
      action="control-here"
      label={props.pending ? 'Taking control…' : 'Control here'}
      primary
      busy={props.pending}
      onClick={props.onControlHere}
    />
  );
}

/** The single-button banners: retry a failed hand back, or answer the agent's request. */
function SoleAction(props: ActionProps) {
  const { pending } = props;
  if (props.kind === 'failed') {
    return (
      <BannerButton action="retry" label="Retry" primary busy={pending} onClick={props.onRetry} />
    );
  }
  const label = pending ? 'Taking over…' : 'Take over';
  return (
    <BannerButton
      action="take-over"
      label={label}
      primary
      busy={pending}
      onClick={props.onTakeOver}
    />
  );
}

function Actions(props: ActionProps) {
  const { kind, pending } = props;
  if (kind === 'driving') return <HandBack pending={pending} primary onClick={props.onHandBack} />;
  if (kind === 'failed' || kind === 'requested') return <SoleAction {...props} />;
  return (
    <>
      <FirstAction {...props} />
      <HandBack pending={pending} primary={false} onClick={props.onHandBack} />
    </>
  );
}

/**
 * The always-visible state of the input lock above the live view: the user is in control (here or
 * in another tab), the agent asks for control, or the idle timeout is about to hand control back.
 * The wrapper is a polite status region that stays mounted, so each change is announced once.
 * @param props - the banner to show, the agent's handle and the actions.
 * @returns the status region with the banner inside.
 */
export function ControlBanner(props: ControlBannerProps) {
  const { kind, handle, warningUntil } = props;
  return (
    <div className="control-banner-region" role="status" data-testid="control-banner-region">
      {kind && (
        <div className="control-banner" data-kind={kind} data-testid="control-banner">
          <span className="control-banner-dot" aria-hidden="true" />
          <Message kind={kind} handle={handle} warningUntil={warningUntil} />
          <div className="control-banner-actions">
            <Actions {...props} kind={kind} />
          </div>
        </div>
      )}
    </div>
  );
}
