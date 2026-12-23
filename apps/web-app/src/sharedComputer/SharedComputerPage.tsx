import type { SharedComputerApi } from '../computerApi';
import { ApprovedPackages } from '../computer/ApprovedPackages';
import { SettingsPage } from '../settings/SettingsPage';
import { ComputerActions } from './ComputerActions';
import { AgentsCard, SharedFilesCard, StatusCard } from './ComputerOverview';
import { useSharedComputer, type SharedComputerState } from './useSharedComputer';

const DESCRIPTION = 'Changes here affect every agent without its own computer.';
const INTRO =
  'The computer all your agents share, unless an agent has its own. Opening this page does not wake it.';
const LOAD_FAILED = "Couldn't load the computer.";

export interface SharedComputerPageProps {
  api: SharedComputerApi;
  onUnauthorized: () => void;
  onOpenSharedFiles?: () => void;
}

function Ready(props: SharedComputerPageProps & { state: SharedComputerState }) {
  const { api, onUnauthorized, state } = props;
  if (!state.status) return null;
  const status = state.status;
  return (
    <div className="shared-computer-grid">
      <StatusCard status={status}>
        {status.exists && (
          <ComputerActions {...{ api, status, onUnauthorized }} onSettled={state.refresh} />
        )}
      </StatusCard>
      {status.agents.length > 0 && <AgentsCard status={status} />}
      <div className="system-card">
        <ApprovedPackages api={api} active headingLevel="h2" onUnauthorized={onUnauthorized} />
      </div>
      {props.onOpenSharedFiles && <SharedFilesCard onOpen={props.onOpenSharedFiles} />}
    </div>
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

export function SharedComputerPage(props: SharedComputerPageProps) {
  const state = useSharedComputer(props.api, props.onUnauthorized);
  return (
    <SettingsPage
      title="Shared computer"
      description={DESCRIPTION}
      learnMore={<p>{INTRO}</p>}
      actions={
        state.phase === 'ready' ? (
          <button type="button" className="button button-sm" onClick={state.refresh}>
            Refresh
          </button>
        ) : undefined
      }
      width="list"
    >
      <Sections {...props} state={state} />
    </SettingsPage>
  );
}
