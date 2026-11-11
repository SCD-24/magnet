import { useEffect, useRef } from 'react';
import type { SharedComputerApi } from '../computerApi';
import { ApprovedPackages } from '../computer/ApprovedPackages';
import { ComputerActions } from './ComputerActions';
import { AgentsCard, SharedFilesCard, StatusCard } from './ComputerOverview';
import { useSharedComputer, type SharedComputerState } from './useSharedComputer';

const INTRO =
  'The computer all your agents share, unless an agent has its own. Opening this page does not wake it.';
const LOAD_FAILED = "Couldn't load the computer.";

/** Props of SharedComputerPage. */
export interface SharedComputerPageProps {
  /** The user-level computer client; no call takes an agent id. */
  api: SharedComputerApi;
  onUnauthorized: () => void;
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
  /** Opens the Shared files page; the link is shown when given. */
  onOpenSharedFiles?: () => void;
}

/** Title row; the title takes focus when the page opens. */
function Header({ onBack }: { onBack?: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Computer
      </h1>
    </header>
  );
}

function Ready(props: SharedComputerPageProps & { state: SharedComputerState }) {
  const { api, onUnauthorized, state } = props;
  if (!state.status) return null;
  const status = state.status;
  return (
    <>
      <StatusCard status={status} />
      <AgentsCard status={status} />
      {status.exists && (
        <ComputerActions {...{ api, status, onUnauthorized }} onSettled={state.refresh} />
      )}
      <div className="system-card">
        <ApprovedPackages api={api} active headingLevel="h2" onUnauthorized={onUnauthorized} />
      </div>
      {props.onOpenSharedFiles && <SharedFilesCard onOpen={props.onOpenSharedFiles} />}
    </>
  );
}

function Sections(props: SharedComputerPageProps & { state: SharedComputerState }) {
  const { state } = props;
  if (state.phase === 'loading') return <p role="status">Loading the computer…</p>;
  if (state.phase === 'error') {
    return (
      <div className="files-error" role="alert">
        <p>{LOAD_FAILED}</p>
        <button type="button" className="button" onClick={state.retry}>
          Try again
        </button>
      </div>
    );
  }
  return <Ready {...props} />;
}

/**
 * Full-page Computer view: the one computer all the user's agents share. Its status and agents,
 * which agents have root, restart and reset of the system disk (only once it exists), the approved
 * packages and a link to Shared files. It uses only the user-level API, never an agent id.
 * @param props - the user-level client, the expiry callback, the back handler and the files link.
 * @returns the page.
 */
export function SharedComputerPage(props: SharedComputerPageProps) {
  const state = useSharedComputer(props.api, props.onUnauthorized);
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={props.onBack} />
        <p className="system-intro">{INTRO}</p>
        <Sections {...props} state={state} />
      </div>
    </div>
  );
}
