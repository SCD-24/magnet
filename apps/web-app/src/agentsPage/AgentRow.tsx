import { useId } from 'react';
import type { Agent } from '../api';
import type { AgentLifecycle } from '../chat/agentLifecycle';
import { AgentAvatar } from '../chat/AgentAvatar';
import { DEFAULT_AGENT_REASON } from '../chat/defaultAgentReason';
import { formatHandle } from '../chat/handle';
import { modelLabel } from '../chat/modelLabel';
import { OverflowMenu, type OverflowItem } from '../settings/OverflowMenu';

export interface AgentRowProps {
  agent: Agent;
  lifecycle: AgentLifecycle;
  onOpenAgent: (id: string) => void;
}

function menuItems(isDefault: boolean): OverflowItem[] {
  const open = { key: 'open', label: 'Open' };
  return isDefault ? [open] : [open, { key: 'remove', label: 'Remove' }];
}

function RowNotes({ agent, lifecycle, reasonId }: { reasonId: string } & AgentRowProps) {
  const error = lifecycle.errorFor(agent.id);
  return (
    <>
      {agent.id === lifecycle.defaultAgentId && (
        <p id={reasonId} className="settings-help agent-row-note">
          {DEFAULT_AGENT_REASON}
        </p>
      )}
      {error && (
        <p role="alert" className="field-error agent-row-note">
          {error}
        </p>
      )}
    </>
  );
}

export function AgentRow(props: AgentRowProps) {
  const { agent, lifecycle, onOpenAgent } = props;
  const reasonId = useId();
  const isDefault = agent.id === lifecycle.defaultAgentId;
  const choose = (key: string): void => {
    if (key === 'open') onOpenAgent(agent.id);
    else lifecycle.archive(agent.id);
  };
  const name = formatHandle(agent.handle);
  return (
    <li className="agent-row">
      <AgentAvatar agent={agent} />
      <button
        type="button"
        className="agent-row-name agent-row-link"
        onClick={() => onOpenAgent(agent.id)}
      >
        {name}
      </button>
      <span className="agent-row-model">{modelLabel(agent)}</span>
      <span className="agent-row-status">{agent.status}</span>
      <OverflowMenu
        label={`More actions for ${name}`}
        items={menuItems(isDefault)}
        onChoose={choose}
      />
      <RowNotes {...props} reasonId={reasonId} />
    </li>
  );
}

export function ArchivedRow({ agent, lifecycle }: Omit<AgentRowProps, 'onOpenAgent'>) {
  const error = lifecycle.errorFor(agent.id);
  return (
    <li className="agent-row agent-row-archived">
      <AgentAvatar agent={agent} />
      <span className="agent-row-name">{formatHandle(agent.handle)}</span>
      <span className="agent-row-model">{modelLabel(agent)}</span>
      <button
        type="button"
        className="button-danger-text"
        onClick={() => lifecycle.askDelete(agent.id)}
      >
        Delete permanently…
      </button>
      {error && (
        <p role="alert" className="field-error agent-row-note">
          {error}
        </p>
      )}
    </li>
  );
}
