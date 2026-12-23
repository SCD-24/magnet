import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import { AgentDeleteSlot, useAgentLifecycle, type AgentLifecycle } from '../chat/agentLifecycle';
import { modelLabel } from '../chat/modelLabel';
import { SettingsFilterBar } from '../settings/SettingsFilterBar';
import { SettingsSection } from '../settings/SettingsPage';
import { AgentRow, ArchivedRow } from './AgentRow';

const HEADING_ID = 'your-agents-heading';
const REMOVE_HELP =
  'Remove archives an agent, which you can undo from its panel. An archived agent can be deleted permanently.';

type AgentSort = 'name' | 'model' | 'status';

export interface YourAgentsSectionProps {
  api: Api;
  agents: Agent[];
  archivedAgents?: Agent[];
  defaultAgentId?: string;
  onUnauthorized: () => void;
  onOpenAgent: (id: string) => void;
  onNewAgent: () => void;
  onAgentPlaced: (agent: Agent) => void;
  onAgentRemoved: (id: string) => void;
}

function sortAgents(agents: Agent[], sort: AgentSort): Agent[] {
  return [...agents].sort((a, b) => {
    if (sort === 'model') {
      return modelLabel(a).localeCompare(modelLabel(b)) || a.handle.localeCompare(b.handle);
    }
    if (sort === 'status') {
      return (a.status ?? '').localeCompare(b.status ?? '') || a.handle.localeCompare(b.handle);
    }
    return a.handle.localeCompare(b.handle);
  });
}

function filterAgents(agents: Agent[], query: string, sort: AgentSort): Agent[] {
  const trimmed = query.trim().toLowerCase();
  const matched = trimmed
    ? agents.filter((agent) =>
        `${agent.handle} ${agent.title ?? ''} ${modelLabel(agent)} ${agent.status ?? ''}`
          .toLowerCase()
          .includes(trimmed),
      )
    : agents;
  return sortAgents(matched, sort);
}

function SortSelect({ value, onChange }: { value: AgentSort; onChange: (v: AgentSort) => void }) {
  return (
    <label className="agent-sort-label">
      <span className="visually-hidden">Sort agents</span>
      <select
        className="input agent-sort-select"
        aria-label="Sort agents"
        value={value}
        onChange={(event) => onChange(event.target.value as AgentSort)}
      >
        <option value="name">Sort: Name</option>
        <option value="model">Sort: Model</option>
        <option value="status">Sort: Status</option>
      </select>
    </label>
  );
}

function ActiveList(
  props: YourAgentsSectionProps & {
    lifecycle: AgentLifecycle;
    visible: Agent[];
    filtered: boolean;
  },
) {
  if (props.agents.length === 0) {
    return (
      <div className="empty-state">
        <p className="settings-empty">No agents yet. Create your first agent to start chatting.</p>
      </div>
    );
  }
  if (props.visible.length === 0 && props.filtered) {
    return (
      <ul className="agents-page-list agent-rows" aria-label="Your agents">
        <li className="settings-empty agent-empty-row">No agents match your search.</li>
      </ul>
    );
  }
  return (
    <ul className="agents-page-list agent-rows" aria-label="Your agents">
      {props.visible.map((agent) => (
        <AgentRow
          key={agent.id}
          agent={agent}
          lifecycle={props.lifecycle}
          onOpenAgent={props.onOpenAgent}
        />
      ))}
    </ul>
  );
}

function ArchivedGroup({ archived, lifecycle }: { archived: Agent[]; lifecycle: AgentLifecycle }) {
  if (archived.length === 0) return null;
  return (
    <details className="agent-archived">
      <summary>Archived ({archived.length})</summary>
      <ul className="agents-page-list agent-rows" aria-label="Archived agents">
        {archived.map((agent) => (
          <ArchivedRow key={agent.id} agent={agent} lifecycle={lifecycle} />
        ))}
      </ul>
    </details>
  );
}

function useSection(props: YourAgentsSectionProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [deletedCount, setDeletedCount] = useState(0);
  const onAgentRemoved = (id: string): void => {
    props.onAgentRemoved(id);
    setDeletedCount((count) => count + 1);
  };
  useEffect(() => {
    if (deletedCount > 0) heading.current?.focus();
  }, [deletedCount]);
  const lifecycle = useAgentLifecycle({ ...props, onAgentRemoved });
  return { heading, lifecycle };
}

export function YourAgentsSection(props: YourAgentsSectionProps) {
  const { heading, lifecycle } = useSection(props);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<AgentSort>('name');
  const visible = useMemo(
    () => filterAgents(props.agents, query, sort),
    [props.agents, query, sort],
  );
  const filtered = query.trim() !== '';
  return (
    <SettingsSection
      title="Your agents"
      description={REMOVE_HELP}
      headingId={HEADING_ID}
      headingRef={heading}
    >
      <div className="app-actions">
        <button type="button" className="button button-primary" onClick={props.onNewAgent}>
          New agent
        </button>
      </div>
      {props.agents.length > 0 && (
        <SettingsFilterBar
          searchLabel="Search agents"
          searchPlaceholder="Search by handle, model or status…"
          query={query}
          onQueryChange={setQuery}
          extra={<SortSelect value={sort} onChange={setSort} />}
          summary={
            filtered ? `Showing ${visible.length} of ${props.agents.length} agents` : undefined
          }
        />
      )}
      <ActiveList {...props} lifecycle={lifecycle} visible={visible} filtered={filtered} />
      <ArchivedGroup archived={props.archivedAgents ?? []} lifecycle={lifecycle} />
      <AgentDeleteSlot
        lifecycle={lifecycle}
        api={props.api}
        onUnauthorized={props.onUnauthorized}
      />
    </SettingsSection>
  );
}
