import type { SharedComputerStatus } from '@magnet/api-contract';
import type { SharedComputerApi } from '../computerApi';
import { ComputerRestart } from '../computer/ComputerRestart';
import { useComputerRestart } from '../computer/useComputerRestart';
import { ResetSystemDisk, SHARED_RESET_EFFECTS } from './ResetSystemDisk';

const RESET_INTRO =
  'Puts a fresh system on this computer. You see what happens and confirm before anything is sent.';

export interface ComputerActionsProps {
  api: SharedComputerApi;
  status: SharedComputerStatus;
  onSettled: () => void;
  onUnauthorized: () => void;
}

function subjectOf(status: SharedComputerStatus) {
  return {
    exists: status.exists,
    agentsOnVm: status.agents.length,
    isolated: false,
    programsRunning: status.programs_running,
    held: false,
  };
}

export function ComputerActions({ api, status, onSettled, onUnauthorized }: ComputerActionsProps) {
  const restart = useComputerRestart({ api, onSettled, onUnauthorized });
  return (
    <>
      <ComputerRestart computer={subjectOf(status)} restart={restart} />
      <div className="computer-danger-zone">
        <p className="system-description">{RESET_INTRO}</p>
        <ResetSystemDisk
          restart={restart}
          programsRunning={status.programs_running}
          effects={SHARED_RESET_EFFECTS}
        />
      </div>
      <p className="system-status" aria-live="polite" data-testid="computer-restart-notice">
        {restart.message}
      </p>
    </>
  );
}
