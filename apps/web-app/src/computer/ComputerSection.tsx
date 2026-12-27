import { useId, type ReactNode } from 'react';
import type { ComputerStatus } from '@magnet/api-contract';
import type { StepUpState } from '../auth';
import { formatHandle } from '../chat/handle';
import type { ComputerAccess } from '../computerApi';
import { InlineError } from '../states/InlineError';
import type { StreamFactory } from '../stream';
import { computerPageAside } from './AgentComputerExtras';
import { ComputerToolSwitch, type ComputerToolSwitchProps } from './ComputerToolSwitch';
import { ComputerPlacement } from './ComputerPlacement';
import { ComputerStatusLine } from './ComputerStatusLine';
import { ComputerViewer, computerCaption } from './ComputerViewer';
import { ControlBanner, type BannerKind } from './ControlBanner';
import { EmptyViewHint, LiveView } from './LiveView';
import { CONTROL_ERRORS, type ControlNotice, type ControlState } from './useControl';
import { useComputerSession, type ComputerSession } from './useComputerSession';
import type { LiveEnd, LivePhase } from './useLiveView';

export interface ComputerSectionProps {
  access?: ComputerAccess;
  agentId: string;
  active: boolean;
  onUnauthorized: () => void;
  onOpenSharedFiles?: () => void;
  onOpenComputer?: () => void;
  stream?: StreamFactory;
  handle?: string;
  tools?: ComputerToolSwitchProps['api'];
  stepUp?: (state: StepUpState) => Promise<void>;
  resumedRoot?: boolean;
}

const END_TEXT: Record<LiveEnd, string> = {
  session: 'Your session ended. Sign in again to watch.',
  gone: 'This agent no longer exists.',
  asleep: 'The computer went to sleep.',
  full: 'Too many people are watching this computer. Try again in a moment.',
  failed: 'The live view failed. Try again.',
  dropped: 'The live view disconnected.',
  idle: 'The live view stopped because this tab was in the background.',
  not_ready: 'The computer is not ready yet. Try again in a moment.',
  offline: 'The computer is offline.',
  timeout: 'The computer did not wake up in time. Try again.',
  error: 'Could not start the live view. Try again.',
};

interface BodyProps extends ComputerSectionProps {
  access: ComputerAccess;
}

const BUSY: ReadonlySet<LivePhase> = new Set<LivePhase>(['waking', 'connecting', 'live']);

interface ActionsProps {
  session: ComputerSession;
  canTakeOver: boolean;
  onOpenSharedFiles?: (() => void) | undefined;
}

function WatchButton({ session }: { session: ComputerSession }) {
  const { live, control, stop } = session;
  const asleep = control.status?.state === 'asleep';
  if (BUSY.has(live.phase)) {
    return (
      <button type="button" className="button button-sm" onClick={stop}>
        {live.phase === 'waking' ? 'Cancel' : 'Stop watching'}
      </button>
    );
  }
  return (
    <button type="button" className="button button-sm" onClick={live.watch}>
      {asleep ? 'Wake and watch' : 'Watch live'}
    </button>
  );
}

function TakeOverButton({ session }: { session: ComputerSession }) {
  const { control, takeOver, takeOverRef } = session;
  return (
    <button
      type="button"
      className="button button-sm"
      ref={takeOverRef}
      aria-busy={control.pending ? 'true' : undefined}
      aria-disabled={control.pending ? 'true' : undefined}
      onClick={control.pending ? undefined : takeOver}
    >
      {control.pending ? 'Taking over…' : 'Take over'}
    </button>
  );
}

function ComputerActions({ session, canTakeOver, onOpenSharedFiles }: ActionsProps) {
  return (
    <>
      <div className="computer-actions">
        <WatchButton session={session} />
        {canTakeOver && <TakeOverButton session={session} />}
        {session.live.phase === 'live' && (
          <button
            type="button"
            className="button button-sm"
            onClick={() => session.setExpanded(true)}
          >
            Expand
          </button>
        )}
        {onOpenSharedFiles && (
          <button type="button" className="button button-sm" onClick={onOpenSharedFiles}>
            Shared files
          </button>
        )}
      </div>
      {canTakeOver && <p className="settings-help computer-hint">Works best with a keyboard.</p>}
    </>
  );
}

interface NoticeProps {
  phase: LivePhase;
  end: LiveEnd | undefined;
  owner: string | undefined;
}

function ComputerNotice({ phase, end, owner }: NoticeProps) {
  const computer = (owner ?? 'the agent') + "'s computer";
  if (phase === 'waking') {
    return (
      <p className="settings-help">{'Waking ' + computer + '. The view opens when it is ready.'}</p>
    );
  }
  if (phase === 'connecting') {
    return (
      <p className="settings-help" role="status">
        {'Connecting to ' + computer + '…'}
      </p>
    );
  }
  if (phase !== 'ended' || !end) return null;
  return (
    <p className="settings-help computer-ended" role="alert">
      {END_TEXT[end]}
    </p>
  );
}

function bannerKind(control: ControlState): BannerKind | null {
  const state = control.status?.state;
  if (state !== 'agent' && state !== 'user') return null;
  if (control.failed === 'hand_back') return 'failed';
  if (control.driving) return control.warningUntil > 0 ? 'warning' : 'driving';
  if (control.heldElsewhere) return 'elsewhere';
  return control.requested ? 'requested' : null;
}

function noticeText(notice: ControlNotice | null, handle: string): string {
  if (!notice) return '';
  if (notice.kind === 'handed_back') return `Handed back. ${handle} is continuing.`;
  const why = notice.idle ? ' after 5 minutes without input' : '';
  return `Control returned to ${handle}${why}.`;
}

interface MessagesProps {
  session: ComputerSession;
  handle: string;
}

function ControlMessages({ session, handle }: MessagesProps) {
  const { control } = session;
  const retry = control.failed === 'hand_back' ? null : control.error;
  const conflict = retry === CONTROL_ERRORS.conflict;
  return (
    <>
      <p className="settings-help computer-notice" role="status">
        {noticeText(control.notice, handle)}
      </p>
      {conflict && <p className="settings-help computer-conflict">{retry}</p>}
      {retry && !conflict && (
        <InlineError message={retry} retrying={control.pending} onRetry={session.takeOver} />
      )}
    </>
  );
}

function renderBanner(session: ComputerSession, handle: string) {
  const { control } = session;
  return (
    <ControlBanner
      kind={bannerKind(control)}
      handle={handle}
      warningUntil={control.warningUntil}
      pending={control.pending}
      onTakeOver={session.takeOver}
      onHandBack={session.handBack}
      onControlHere={session.controlHere}
      onStay={() => {
        control.dismissWarning();
        session.live.focusCanvas();
      }}
      onRetry={session.handBack}
    />
  );
}

interface OwnerProps {
  owner: string | undefined;
}

function Frame({ session, handle, owner }: MessagesProps & OwnerProps) {
  const { live, control, expanded } = session;
  const hintId = useId();
  const showFrame = live.phase === 'live' || live.phase === 'connecting';
  if (!showFrame || expanded) return null;
  const hint = live.phase === 'live' && !control.driving;
  return (
    <>
      <p className="settings-help">{computerCaption(control.driving, owner)}</p>
      <LiveView
        host={live.host}
        handle={handle}
        {...(owner ? { owner } : {})}
        interactive={control.driving}
        connecting={live.phase === 'connecting'}
        {...(hint ? { describedBy: hintId } : {})}
      />
      {hint && <EmptyViewHint owner={owner} id={hintId} />}
    </>
  );
}

function StatusLine({ session }: { session: ComputerSession }) {
  const { control, live } = session;
  const opening = live.phase === 'waking' || live.phase === 'connecting';
  const status: ComputerStatus | null =
    opening && control.status?.state === 'asleep'
      ? { ...control.status, state: 'waking' }
      : control.status;
  return (
    <ComputerStatusLine
      status={status}
      loading={session.loading}
      failed={session.failed}
      driving={control.driving}
      focusRef={session.statusRef}
    />
  );
}

interface ExpandedProps extends OwnerProps {
  session: ComputerSession;
  banner: ReactNode;
}

function Expanded({ session, owner, banner }: ExpandedProps) {
  const { live, control, setExpanded } = session;
  return (
    <ComputerViewer
      host={live.host}
      {...(owner ? { handle: owner } : {})}
      driving={control.driving}
      banner={banner}
      onClose={() => setExpanded(false)}
    />
  );
}

function Placement({
  body,
  handle,
  session,
}: {
  body: BodyProps;
  handle: string;
  session: ComputerSession;
}) {
  const common = {
    api: body.access.api,
    agentId: body.agentId,
    active: body.active,
    onUnauthorized: body.onUnauthorized,
  };
  const onRestarted = (): void => session.assume('waking');
  const aside = computerPageAside({ ...common, onOpenComputer: body.onOpenComputer });
  const status = session.control.status;
  const polled = { status, refreshStatus: session.refresh, computerState: status?.state };
  const { stepUp, agentId, resumedRoot } = body;
  const root = stepUp && { agentId, stepUp, resumed: resumedRoot === true };
  return <ComputerPlacement {...common} {...{ handle, onRestarted, aside, root }} {...polled} />;
}

function canTakeOver({ control, live }: ComputerSession): boolean {
  return live.phase === 'live' && control.status?.state === 'agent' && !control.requested;
}

export const COMPUTER_DOCS_URL =
  'https://github.com/SCD-24/magnet/blob/main/docs/architecture/agent-computer.md';

function ComputerUnavailable() {
  return (
    <p className="settings-help computer-unavailable" role="status">
      Agent computers aren&apos;t available on this deployment yet.{' '}
      <a href={COMPUTER_DOCS_URL} target="_blank" rel="noopener noreferrer">
        Learn more in the docs
      </a>
    </p>
  );
}

function handleNames(handle: string | undefined): { owner: string | undefined; handle: string } {
  const owner = handle ? formatHandle(handle) : undefined;
  return { owner, handle: owner ?? 'The agent' };
}

function ComputerBody(props: BodyProps) {
  const session = useComputerSession(props);
  const { live, expanded } = session;
  if (session.control.status?.available === false) return <ComputerUnavailable />;
  const { owner, handle } = handleNames(props.handle);
  const banner = renderBanner(session, handle);
  return (
    <>
      {!expanded && banner}
      <StatusLine session={session} />
      <ComputerNotice phase={live.phase} end={live.end} owner={owner} />
      <Frame session={session} handle={handle} owner={owner} />
      <ComputerActions
        session={session}
        canTakeOver={canTakeOver(session)}
        onOpenSharedFiles={props.onOpenSharedFiles}
      />
      <ControlMessages session={session} handle={handle} />
      <Placement body={props} handle={handle} session={session} />
      {expanded && live.phase === 'live' && (
        <Expanded session={session} owner={owner} banner={banner} />
      )}
    </>
  );
}

function ToolSwitch({ tools, agentId, onUnauthorized }: ComputerSectionProps) {
  if (!tools) return null;
  return (
    <ComputerToolSwitch
      key={agentId}
      api={tools}
      agentId={agentId}
      onUnauthorized={onUnauthorized}
    />
  );
}

export function ComputerSection(props: ComputerSectionProps) {
  const { access, agentId } = props;
  return (
    <section
      className="settings-section computer-section"
      aria-labelledby="computer-heading"
      data-testid="computer-section"
    >
      <h3 id="computer-heading" tabIndex={-1} data-panel-section="computer">
        Computer
      </h3>
      <ToolSwitch {...props} />
      {access ? (
        <ComputerBody key={agentId} {...props} access={access} />
      ) : (
        <p className="settings-help">The computer view is not available.</p>
      )}
    </section>
  );
}
