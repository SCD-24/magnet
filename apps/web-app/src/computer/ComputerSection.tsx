import type { ReactNode } from 'react';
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
import { LiveView } from './LiveView';
import { CONTROL_ERRORS, type ControlNotice, type ControlState } from './useControl';
import { useComputerSession, type ComputerSession } from './useComputerSession';
import type { LiveEnd, LivePhase } from './useLiveView';

/** Props of ComputerSection. */
export interface ComputerSectionProps {
  /** Computer API and stream; without it the section says the view is unavailable. */
  access?: ComputerAccess;
  agentId: string;
  /** True while the Computer tab is showing; status polling and the live view stop otherwise. */
  active: boolean;
  onUnauthorized: () => void;
  /** Adds a 'Shared files' button. */
  onOpenSharedFiles?: () => void;
  /** Opens the Computer page from the links under the placement. */
  onOpenComputer?: () => void;
  /** Live events for the input lock; without it the lock follows status reads and responses. */
  stream?: StreamFactory;
  /** The agent's handle, named in the control banner and the live view labels. */
  handle?: string;
  /** Tools API; without it the "use its computer" switch is not shown. */
  tools?: ComputerToolSwitchProps['api'];
  /** Turning root on may need a step-up; without it the root switch offers no Verify. */
  stepUp?: (state: StepUpState) => Promise<void>;
  /** Back from the step-up the root switch of this agent asked for. */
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
  /** The agent's @handle, or undefined when none is known. */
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

/** The banner that fits who holds the lock, or null while the agent works undisturbed. */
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

/** What the last control action left to say: a polite notice, a conflict, or a retryable error. */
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

/** owner: the agent's handle with its leading @, or undefined when none is known. */
interface OwnerProps {
  owner: string | undefined;
}

function Frame({ session, handle, owner }: MessagesProps & OwnerProps) {
  const { live, control, expanded } = session;
  const showFrame = live.phase === 'live' || live.phase === 'connecting';
  if (!showFrame || expanded) return null;
  return (
    <>
      <p className="settings-help">{computerCaption(control.driving, owner)}</p>
      <LiveView
        host={live.host}
        handle={handle}
        {...(owner ? { owner } : {})}
        interactive={control.driving}
        connecting={live.phase === 'connecting'}
      />
    </>
  );
}

function StatusLine({ session }: { session: ComputerSession }) {
  const { control } = session;
  return (
    <ComputerStatusLine
      status={control.status}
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

/** Where the computer runs, then links to the Computer page; a restart shows it waking at once. */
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

/** Where the plan for agent computers is written down. */
export const COMPUTER_DOCS_URL =
  'https://github.com/SCD-24/magnet/blob/main/docs/architecture/agent-computer.md';

/** Shown instead of the controls when the deployment has no real VM driver yet. */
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

/** The handle as the section names it, and the owner text when a handle is known. */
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

/**
 * Computer tab of the agent panel: the state of the agent's computer, a Wake and watch / Watch live
 * action, a live desktop that can expand into a dialog, Take over / Hand back with the banner
 * that says who is in control and where the computer runs. On its own computer: restart, reset of
 * the system disk and any reinstall offer; the shared computer's controls are on the Computer page.
 * The status is read only while the tab is open and never wakes the computer; watching does.
 * @param props - access, agent, tab activity, stream and callbacks.
 * @returns the section.
 */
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
