import { useEffect, useState } from 'react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import type { Agent } from '../api';
import { SecretErrorText } from '../chat/SecretRequestCard';
import { ConfirmRemove } from './ConfirmRemove';
import { GiveOwnComputer } from './GiveOwnComputer';

export type CheckAll = () => Promise<string | null>;

export interface WithheldFixProps {
  row: SecretSummary;
  agents: Agent[];
  agentIds: string[];
  onGiveOwn?: ((agentId: string) => void) | undefined;
  onCheckAll?: CheckAll | undefined;
}

function focusEditRouting(row: SecretSummary): void {
  document.getElementById(`secret-${row.id}-edit-routing`)?.focus();
}

function useCheckAll(row: SecretSummary, run: CheckAll) {
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const confirm = async (): Promise<boolean> => {
    setError('');
    const failed = await run();
    if (failed !== null) setError(failed);
    else setDone(true);
    return failed === null;
  };
  useEffect(() => {
    if (done) focusEditRouting(row);
  }, [done, row]);
  return { error, done, confirm };
}

function CheckAllAgents({ row, onCheckAll }: { row: SecretSummary; onCheckAll: CheckAll }) {
  const { error, done, confirm } = useCheckAll(row, onCheckAll);
  if (done) return null;
  return (
    <div className="where-give">
      <ConfirmRemove
        action="Check all agents"
        subject={row.name}
        question={`Let every current agent use ${row.name}? That includes an agent with root on the shared computer. Agents you create later are not included.`}
        groupLabel={`Confirm checking all agents for ${row.name}`}
        onConfirm={confirm}
      />
      <p className="settings-help where-note">
        Every current agent can then use it, including one with root on the shared computer.
      </p>
      <SecretErrorText id={`secret-${row.id}-check-all-error`} text={error} />
    </div>
  );
}

export function WithheldFix(props: WithheldFixProps) {
  const { row, agents, agentIds, onGiveOwn, onCheckAll } = props;
  if (!onGiveOwn && !onCheckAll) return null;
  return (
    <div className="where-fix">
      {onGiveOwn && onCheckAll && (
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
      {onCheckAll && <CheckAllAgents row={row} onCheckAll={onCheckAll} />}
    </div>
  );
}
