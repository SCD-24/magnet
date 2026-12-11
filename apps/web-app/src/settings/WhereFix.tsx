import { useEffect, useState } from 'react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { SecretErrorText } from '../chat/SecretRequestCard';
import { ConfirmRemove } from './ConfirmRemove';
import { GiveOwnComputer } from './GiveOwnComputer';

/** Runs the "Open to all agents" write; resolves to null when it worked, else to the text to show. */
export type OpenToAll = () => Promise<string | null>;

/** Props of WithheldFix. */
export interface WithheldFixProps {
  row: SecretSummary;
  agents: Agent[];
  /** The ticked agents on the withheld shared computer line. */
  agentIds: string[];
  /** Opens an agent's Computer tab; absent when the app cannot. */
  onGiveOwn?: ((agentId: string) => void) | undefined;
  /** Opens the secret to all agents; absent when the page cannot. */
  onOpenToAll?: OpenToAll | undefined;
}

/** After a fix the confirm group is gone: focus goes to this row's "Edit routing" button. */
function focusEditRouting(row: SecretSummary): void {
  document.getElementById(`secret-${row.id}-edit-routing`)?.focus();
}

/** The write's error and done flag; focus moves to the row's Edit routing button once it worked. */
function useOpenToAll(row: SecretSummary, run: OpenToAll) {
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const confirm = async (): Promise<boolean> => {
    setError('');
    const failed = await run();
    if (failed !== null) setError(failed);
    else setDone(true);
    return failed === null;
  };
  // Focus moves once the question is gone, or it would fall to the body.
  useEffect(() => {
    if (done) focusEditRouting(row);
  }, [done, row]);
  return { error, done, confirm };
}

/**
 * The second fix: leave all agents unchecked, after a question that says what it costs. A failure
 * shows its text under the button.
 * @param props - the secret and the write.
 * @returns the confirm control, its help and any error.
 */
function OpenToAllAgents({ row, onOpenToAll }: { row: SecretSummary; onOpenToAll: OpenToAll }) {
  const { error, done, confirm } = useOpenToAll(row, onOpenToAll);
  // The status line says it worked; the next read shows the new chip.
  if (done) return null;
  return (
    <div className="where-give">
      <ConfirmRemove
        action="Open to all agents"
        subject={row.name}
        question={`Let every agent use ${row.name}? That includes an agent with root, and every agent with its own computer.`}
        groupLabel={`Confirm opening ${row.name} to all agents`}
        onConfirm={confirm}
      />
      <p className="settings-help where-note">
        Every agent can then use it, including one with root.
      </p>
      <SecretErrorText id={`secret-${row.id}-open-all-error`} text={error} />
    </div>
  );
}

/**
 * The ways to fix a secret that is off on the shared computer: give the agents their own
 * computer first (the safe one), or open the secret to all agents after a confirm.
 * @param props - the secret, the agents on the line and the two actions the page can run.
 * @returns the fix block, or nothing when the page offers neither fix.
 */
export function WithheldFix(props: WithheldFixProps) {
  const { row, agents, agentIds, onGiveOwn, onOpenToAll } = props;
  if (!onGiveOwn && !onOpenToAll) return null;
  return (
    <div className="where-fix">
      {onGiveOwn && onOpenToAll && (
        <p className="settings-help where-note">Fix it one of two ways:</p>
      )}
      {onGiveOwn && (
        <GiveOwnComputer
          secretName={row.name}
          agentIds={agentIds}
          agents={agents}
          onGive={onGiveOwn}
        />
      )}
      {onOpenToAll && <OpenToAllAgents row={row} onOpenToAll={onOpenToAll} />}
    </div>
  );
}
