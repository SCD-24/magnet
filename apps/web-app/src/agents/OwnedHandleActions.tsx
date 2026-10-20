import { useState } from 'react';
import { ApiError, type Agent, type Api } from '../api';
import type { OwnAgent } from './ownAgents';

const RESTORE_FAILED = 'Could not restore the agent. Try again.';

/** Props of OwnedHandleActions. */
export interface OwnedHandleActionsProps {
  api: Api;
  /** The own agent whose handle was typed. */
  entry: OwnAgent;
  onUnauthorized: () => void;
  /** Files a restored agent in the session. */
  onPlaced: (agent: Agent) => void;
  /** Opens an existing agent and closes the modal. */
  onOpenAgent: (id: string) => void;
  /** Asks for the permanent delete of an archived agent. */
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
          if (e instanceof ApiError && e.code === 'unauthorized') onUnauthorized();
          else setError(RESTORE_FAILED);
        },
      );
  };
  return { busy, error, restore };
}

/**
 * What to do about a handle that is one of the caller's own agents: open or show it, or restore
 * or delete it when it is archived.
 * @param props - the own agent and the session callbacks.
 * @returns the action buttons.
 */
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
