import { useEffect, useRef, useState } from 'react';
import { SettingsModal } from '../account/SettingsModal';

/** Command that creates the first agent for the signed-in account. */
export const SEED_COMMAND = 'pnpm --filter @magnet/agent-registry seed:agent';

const TITLE_ID = 'create-agent-title';

/** Props of CreateAgentDialog. */
export interface CreateAgentDialogProps {
  onClose: () => void;
  /** Reloads the agents; the dialog goes away by itself once one appears. */
  onCheck: () => Promise<void>;
}

function useCheck(onCheck: () => Promise<void>) {
  const [checking, setChecking] = useState(false);
  const [missing, setMissing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const check = (): void => {
    setChecking(true);
    setMissing(false);
    void onCheck().finally(() => {
      if (!mounted.current) return;
      setChecking(false);
      setMissing(true);
    });
  };
  return { checking, missing, check };
}

function Steps() {
  return (
    <ol className="welcome-steps">
      <li>
        Run this command in the magnet repository:
        <code className="welcome-command">{SEED_COMMAND}</code>
      </li>
      <li>Come back here and check for your new agent.</li>
    </ol>
  );
}

function CheckButton({ checking, onClick }: { checking: boolean; onClick: () => void }) {
  return (
    <button type="button" className="button button-primary" onClick={onClick} disabled={checking}>
      {checking ? 'Checking…' : 'Check for my agent'}
    </button>
  );
}

/**
 * Guided setup: shows how to create the first agent, then checks whether it exists.
 * @param props - close and check callbacks.
 * @returns the dialog.
 */
export function CreateAgentDialog({ onClose, onCheck }: CreateAgentDialogProps) {
  const { checking, missing, check } = useCheck(onCheck);
  return (
    <SettingsModal onClose={onClose} labelledBy={TITLE_ID} closeLabel="Close">
      <div className="welcome-dialog">
        <h2 id={TITLE_ID} className="welcome-dialog-title">
          Create your first agent
        </h2>
        <Steps />
        <div className="welcome-actions">
          <CheckButton checking={checking} onClick={check} />
        </div>
        <p className="welcome-hint" role="status">
          {missing && !checking ? 'No agent found yet. Run the command, then check again.' : ''}
        </p>
      </div>
    </SettingsModal>
  );
}
