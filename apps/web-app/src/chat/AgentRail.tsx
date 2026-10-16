import type { ReactNode } from 'react';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { modelLabel } from './modelLabel';

/** Props of AgentRail. */
export interface AgentRailProps {
  agents: Agent[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** Pinned to the bottom of the rail. */
  footer?: ReactNode;
}

function RailList({ agents, selectedId, onSelect }: AgentRailProps) {
  return (
    <ul className="rail-list">
      {agents.map((agent) => (
        <li key={agent.id}>
          <button
            type="button"
            className="rail-item"
            aria-current={agent.id === selectedId ? 'true' : undefined}
            aria-describedby={`rail-model-${agent.id}`}
            onClick={() => onSelect(agent.id)}
          >
            <AgentAvatar agent={agent} />
            <span className="rail-item-text">
              <span>{formatHandle(agent.handle)}</span>
              <span id={`rail-model-${agent.id}`} className="rail-item-model" aria-hidden="true">
                {modelLabel(agent)}
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function RailSelect({ agents, selectedId, onSelect }: AgentRailProps) {
  return (
    <label className="rail-picker">
      <span className="rail-title">Agent</span>
      <select
        className="rail-select"
        value={selectedId}
        onChange={(event) => onSelect(event.target.value)}
      >
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {formatHandle(agent.handle)}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Agent list: a nav rail on wide screens, a labelled select under 720px.
 * @param props - agents, selection and change callback.
 * @returns the rail.
 */
export function AgentRail(props: AgentRailProps) {
  return (
    <nav className="rail" aria-label="Agents">
      <RailList {...props} />
      <RailSelect {...props} />
      {props.footer && <div className="rail-footer">{props.footer}</div>}
    </nav>
  );
}
