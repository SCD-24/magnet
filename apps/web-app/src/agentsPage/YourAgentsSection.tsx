import { useEffect, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import { AgentDeleteSlot, useAgentLifecycle, type AgentLifecycle } from '../chat/agentLifecycle';
import { SettingsSection } from '../settings/SettingsPage';
import { AgentRow, ArchivedRow } from './AgentRow';

const HEADING_ID = 'your-agents-heading';
const REMOVE_HELP =
  'Remove archives an agent, which you can undo from its panel. An archived agent can be deleted permanently.';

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

function ActiveList(props: YourAgentsSectionProps & { lifecycle: AgentLifecycle }) {
  const active = [...props.agents].sort((a, b) => a.handle.localeCompare(b.handle));
  return (
    <ul className="agents-page-list agent-rows" aria-label="Your agents">
      {active.map((agent) => (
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
      <ActiveList {...props} lifecycle={lifecycle} />
      <ArchivedGroup archived={props.archivedAgents ?? []} lifecycle={lifecycle} />
      <AgentDeleteSlot
        lifecycle={lifecycle}
        api={props.api}
        onUnauthorized={props.onUnauthorized}
      />
    </SettingsSection>
  );
}
