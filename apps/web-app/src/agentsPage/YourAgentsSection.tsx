import { useEffect, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import { AgentDeleteSlot, useAgentLifecycle, type AgentLifecycle } from '../chat/agentLifecycle';
import { SettingsSection } from '../settings/SettingsPage';
import { AgentRow, ArchivedRow } from './AgentRow';

const HEADING_ID = 'your-agents-heading';
/** What Remove does: it archives; an archived agent can then be deleted permanently. */
const REMOVE_HELP =
  'Remove archives an agent, which you can undo from its panel. An archived agent can be deleted permanently.';

/** Props of YourAgentsSection. */
export interface YourAgentsSectionProps {
  api: Api;
  agents: Agent[];
  archivedAgents?: Agent[];
  /** The user's default agent: it can be neither archived nor deleted. */
  defaultAgentId?: string;
  onUnauthorized: () => void;
  /** Opens the agent's conversation and panel. */
  onOpenAgent: (id: string) => void;
  onNewAgent: () => void;
  /** Files an archived agent in the session. */
  onAgentPlaced: (agent: Agent) => void;
  /** Drops a permanently deleted agent from the session. */
  onAgentRemoved: (id: string) => void;
}

/** Active agents as rows, sorted by handle. */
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

/** The collapsed group of archived agents; absent when there are none. */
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

/** The lifecycle, and a focus request for the heading once an agent has been deleted. */
function useSection(props: YourAgentsSectionProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [deletedCount, setDeletedCount] = useState(0);
  const onAgentRemoved = (id: string): void => {
    props.onAgentRemoved(id);
    setDeletedCount((count) => count + 1);
  };
  useEffect(() => {
    // Runs after the closed dialog restored focus to the removed row, so the heading wins.
    if (deletedCount > 0) heading.current?.focus();
  }, [deletedCount]);
  const lifecycle = useAgentLifecycle({ ...props, onAgentRemoved });
  return { heading, lifecycle };
}

/**
 * The Your agents section of the Agents page: active agents as rows with a More actions menu (Open, Remove), New agent,
 * and a collapsed group of archived agents with Delete permanently….
 * @param props - the agents, the backend and the session callbacks.
 * @returns the section.
 */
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
