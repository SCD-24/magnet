import { useId } from 'react';
import type { Agent } from '../api';
import type { AgentLifecycle } from '../chat/agentLifecycle';
import { AgentAvatar } from '../chat/AgentAvatar';
import { DEFAULT_AGENT_REASON } from '../chat/defaultAgentReason';
import { formatHandle } from '../chat/handle';
import { modelLabel } from '../chat/modelLabel';
import { OverflowMenu, type OverflowItem } from '../settings/OverflowMenu';

/** Props of AgentRow. */
export interface AgentRowProps {
  agent: Agent;
  lifecycle: AgentLifecycle;
  onOpenAgent: (id: string) => void;
}

/** Menu items of an active agent; the default agent cannot be removed. */
function menuItems(isDefault: boolean): OverflowItem[] {
  const open = { key: 'open', label: 'Open' };
  return isDefault ? [open] : [open, { key: 'remove', label: 'Remove' }];
}

/** The last failure of an action on the agent, and why the default agent has no Remove. */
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

/**
 * One active agent as a list row: avatar, name, model and status, with Open and Remove in a menu.
 * @param props - the agent, the lifecycle and the open handler.
 * @returns the row.
 */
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
      <span className="agent-row-name">{name}</span>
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

/**
 * One archived agent: its name and a red Delete permanently… button.
 * @param props - the agent and the lifecycle.
 * @returns the row.
 */
export function ArchivedRow({ agent, lifecycle }: Omit<AgentRowProps, 'onOpenAgent'>) {
  const error = lifecycle.errorFor(agent.id);
  return (
    <li className="agent-row">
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
