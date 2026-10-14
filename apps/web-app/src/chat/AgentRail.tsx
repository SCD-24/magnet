import type { Agent } from '../api';
import { formatHandle } from './handle';

/** Props of AgentRail. */
export interface AgentRailProps {
  agents: Agent[];
  selectedId: string;
  onSelect: (id: string) => void;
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
            onClick={() => onSelect(agent.id)}
          >
            {formatHandle(agent.handle)}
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
      <p className="rail-title rail-heading">Agents</p>
      <RailList {...props} />
      <RailSelect {...props} />
    </nav>
  );
}
