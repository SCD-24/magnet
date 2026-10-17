import { useState } from 'react';
import type { ComputerAccess } from '../computerApi';
import { ComputerStatusLine } from './ComputerStatusLine';
import { ComputerViewer } from './ComputerViewer';
import { LiveView } from './LiveView';
import { useComputerStatus } from './useComputerStatus';
import { useLiveView, type LiveEnd, type LivePhase } from './useLiveView';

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

/** Status, live view and the expanded flag of the Computer tab, wired together. */
function useComputer({ access, agentId, active, onUnauthorized }: BodyProps) {
  const [expanded, setExpanded] = useState(false);
  const control = useComputerStatus({ api: access.api, agentId, enabled: active, onUnauthorized });
  const { status, refresh, assume } = control;
  const live = useLiveView({
    access,
    agentId,
    state: status?.state,
    active,
    onWake: () => assume('waking'),
    onEnded: (end) => {
      setExpanded(false);
      if (end === 'session') onUnauthorized();
      refresh();
    },
  });
  const stop = (): void => {
    setExpanded(false);
    live.stop();
  };
  return { control, live, expanded, setExpanded, stop };
}

const BUSY: ReadonlySet<LivePhase> = new Set<LivePhase>(['waking', 'connecting', 'live']);

interface ActionsProps {
  phase: LivePhase;
  asleep: boolean;
  watch: () => void;
  stop: () => void;
  expand: () => void;
  onOpenSharedFiles?: (() => void) | undefined;
}

function ComputerActions({ phase, asleep, watch, stop, expand, onOpenSharedFiles }: ActionsProps) {
  return (
    <div className="computer-actions">
      {BUSY.has(phase) ? (
        <button type="button" className="button button-sm" onClick={stop}>
          {phase === 'waking' ? 'Cancel' : 'Stop watching'}
        </button>
      ) : (
        <button type="button" className="button button-sm" onClick={watch}>
          {asleep ? 'Wake and watch' : 'Watch live'}
        </button>
      )}
      {phase === 'live' && (
        <button type="button" className="button button-sm" onClick={expand}>
          Expand
        </button>
      )}
      {onOpenSharedFiles && (
        <button type="button" className="button button-sm" onClick={onOpenSharedFiles}>
          Shared files
        </button>
      )}
    </div>
  );
}

function ComputerNotice({ phase, end }: { phase: LivePhase; end: LiveEnd | undefined }) {
  if (phase === 'waking') {
    return <p className="settings-help">Waking the computer. The view opens when it is ready.</p>;
  }
  if (phase !== 'ended' || !end) return null;
  return (
    <p className="settings-help computer-ended" role="alert">
      {END_TEXT[end]}
    </p>
  );
}

function ComputerBody(props: BodyProps) {
  const { control, live, expanded, setExpanded, stop } = useComputer(props);
  const { status } = control;
  const showFrame = live.phase === 'live' || live.phase === 'connecting';
  return (
    <>
      <ComputerStatusLine status={status} loading={control.loading} failed={control.failed} />
      <ComputerNotice phase={live.phase} end={live.end} />
      {showFrame && !expanded && <LiveView host={live.host} />}
      <ComputerActions
        phase={live.phase}
        asleep={status?.state === 'asleep'}
        watch={live.watch}
        stop={stop}
        expand={() => setExpanded(true)}
        onOpenSharedFiles={props.onOpenSharedFiles}
      />
      {expanded && live.phase === 'live' && (
        <ComputerViewer host={live.host} onClose={() => setExpanded(false)} />
      )}
    </>
  );
}

/**
 * Computer tab of the agent panel: the state of the agent's computer, a Wake and watch / Watch live
 * action and a view-only live desktop that can expand into a dialog. The status is read only while
 * the tab is open and never wakes the computer; watching does.
 * @param props - access, agent, tab activity and callbacks.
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
      {access ? (
        <ComputerBody key={agentId} {...props} access={access} />
      ) : (
        <p className="settings-help">The computer view is not available.</p>
      )}
    </section>
  );
}
