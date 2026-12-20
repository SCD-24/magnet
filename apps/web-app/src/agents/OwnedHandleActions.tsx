import { useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import type { OwnAgent } from './ownAgents';

const RESTORE_FAILED = 'Could not restore the agent. Try again.';

export interface OwnedHandleActionsProps {
  api: Api;
  entry: OwnAgent;
  onUnauthorized: () => void;
  onPlaced: (agent: Agent) => void;
  onOpenAgent: (id: string) => void;
  onAskDelete: (agent: Agent) => void;
}

function useRestore(props: OwnedHandleActionsProps) {
  const { api, entry, onUnauthorized, onPlaced, onOpenAgent } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const restore = (): void => {
    if (busy) return;
    setBusy(true);
    setError('');
    Promise.resolve()
      .then(() => api.unarchiveAgent(entry.agent.id, entry.agent.version ?? 0))
      .then(
        (saved) => {
          onPlaced(saved);
          onOpenAgent(saved.id);
        },
        (e: unknown) => {
          setBusy(false);
          if (isUnauthorized(e)) onUnauthorized();
          else setError(RESTORE_FAILED);
        },
      );
  };
  return { busy, error, restore };
}

export function OwnedHandleActions(props: OwnedHandleActionsProps) {
  if (props.entry.state === 'archived') return <ArchivedActions {...props} />;
  const { entry, onOpenAgent } = props;
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={() => onOpenAgent(entry.agent.id)}>
        {entry.state === 'hidden' ? 'Show it' : 'Open it'}
      </button>
    </div>
  );
}

function ArchivedActions(props: OwnedHandleActionsProps) {
  const { entry, onAskDelete } = props;
  const { busy, error, restore } = useRestore(props);
  return (
    <>
      <div className="new-agent-actions">
        <button type="button" className="button" disabled={busy} onClick={restore}>
          {busy ? 'Restoring…' : 'Restore'}
        </button>
        <button
          type="button"
          className="button button-danger"
          disabled={busy}
          onClick={() => onAskDelete(entry.agent)}
        >
          Delete
        </button>
      </div>
      <p role="alert" className="field-error">
        {error}
      </p>
    </>
  );
}
