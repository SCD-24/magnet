import { useState } from 'react';
import type { Agent, Api } from '../api';
import { RenameAgentDialog } from './RenameAgentDialog';

/** The open state of the rename dialog: the agent being renamed, if any. */
export interface AgentRenaming {
  renaming?: Agent;
  closeRename: () => void;
}

/**
 * Open state of the rename-agent dialog.
 * @returns the agent awaiting a new handle, a function that opens it and the close callback.
 */
export function useAgentRenaming() {
  const [renaming, setRenaming] = useState<Agent | undefined>(undefined);
  return {
    renaming,
    // Archived agents cannot be renamed, so they never open the dialog.
    openRename: (agent: Agent | undefined) =>
      setRenaming(agent?.status === 'archived' ? undefined : agent),
    closeRename: () => setRenaming(undefined),
  };
}

/** Puts focus back on an agent's rail row once the dialog that came from it has unmounted. */
function focusAgentRow(agentId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-agent-id="${CSS.escape(agentId)}"]`)?.focus();
  }, 0);
}

interface SlotProps {
  lifecycle: AgentRenaming;
  /** The agents as listed now, so a refreshed version reaches the dialog. */
  agents: Agent[];
  api: Api;
  onUnauthorized: () => void;
  /** Files the agent the server returned in the session. */
  onAgentPlaced?: (agent: Agent) => void;
}

/**
 * The rename-agent dialog while an agent is being renamed; the returned agent goes to the session
 * so the rail, header, mentions and members show the new handle at once.
 * @param props - the lifecycle with the open state, the agents, the backend and the session callbacks.
 * @returns the dialog, or nothing.
 */
export function AgentRenameSlot(props: SlotProps) {
  const { lifecycle, agents, api, onUnauthorized, onAgentPlaced } = props;
  const agent = agents.find((candidate) => candidate.id === lifecycle.renaming?.id);
  if (!agent) return null;
  const close = (): void => {
    lifecycle.closeRename();
    focusAgentRow(agent.id);
  };
  return (
    <RenameAgentDialog
      agent={agent}
      api={api}
      onUnauthorized={onUnauthorized}
      onClose={close}
      onRenamed={(saved) => {
        onAgentPlaced?.(saved);
        close();
      }}
    />
  );
}
