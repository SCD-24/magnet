import type { SharedComputerStatus } from '@magnet/api-contract';
import type { SharedComputerApi } from '../computerApi';
import { ComputerRestart } from '../computer/ComputerRestart';
import { useComputerRestart } from '../computer/useComputerRestart';
import { ResetSystemDisk, SHARED_RESET_EFFECTS } from './ResetSystemDisk';

const RESET_INTRO =
  'Puts a fresh system on this computer. You see what happens and confirm before anything is sent.';

/** Props of ComputerActions. */
export interface ComputerActionsProps {
  api: SharedComputerApi;
  /** The shared computer as last read; it must exist. */
  status: SharedComputerStatus;
  /** Reads the status again after every attempt that reached the server. */
  onSettled: () => void;
  onUnauthorized: () => void;
}

/** The shared computer as the restart section sees it. */
function subjectOf(status: SharedComputerStatus) {
  return {
    exists: status.exists,
    agentsOnVm: status.agents.length,
    isolated: false,
    programsRunning: status.programs_running,
    held: false,
  };
}

/**
 * Restart (a normal button) and, set apart below it, Reset system disk (a red text button) for
 * the shared computer, to sit inside the Status card. Both go through one restart control, so they
 * share its busy state and its refusals, which one status line announces.
 * @param props - the user-level client, the status, the reread and the sign-out callback.
 * @returns the grouped actions and the status line.
 */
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
