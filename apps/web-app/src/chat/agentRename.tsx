import { useState } from 'react';
import type { Agent, Api } from '../api';
import { RenameAgentDialog } from './RenameAgentDialog';

export interface AgentRenaming {
  renaming?: Agent;
  closeRename: () => void;
}

export function useAgentRenaming() {
  const [renaming, setRenaming] = useState<Agent | undefined>(undefined);
  return {
    renaming,
    openRename: (agent: Agent | undefined) =>
      setRenaming(agent?.status === 'archived' ? undefined : agent),
    closeRename: () => setRenaming(undefined),
  };
}

function focusAgentRow(agentId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-agent-id="${CSS.escape(agentId)}"]`)?.focus();
  }, 0);
}

interface SlotProps {
  lifecycle: AgentRenaming;
  agents: Agent[];
  api: Api;
  onUnauthorized: () => void;
  onAgentPlaced?: (agent: Agent) => void;
}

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
