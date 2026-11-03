import { useEffect, useId, useRef, useState } from 'react';
import type { Agent, Api } from '../api';
import { AgentDeleteSlot, useAgentLifecycle, type AgentLifecycle } from '../chat/agentLifecycle';
import { DEFAULT_AGENT_REASON } from '../chat/defaultAgentReason';
import { formatHandle } from '../chat/handle';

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

interface RemoveProps {
  agent: Agent;
  lifecycle: AgentLifecycle;
  reasonId: string;
}

/** Archives an active agent or asks to delete an archived one; off (with its reason) for the default. */
function RemoveButton({ agent, lifecycle, reasonId }: RemoveProps) {
  const isDefault = agent.id === lifecycle.defaultAgentId;
  const archived = agent.status === 'archived';
  const remove = (): void => {
    if (isDefault) return;
    if (archived) lifecycle.askDelete(agent.id);
    else lifecycle.archive(agent.id);
  };
  return (
    <button
      type="button"
      className={archived ? 'button button-sm button-danger' : 'button button-sm'}
      aria-disabled={isDefault || undefined}
      aria-describedby={isDefault ? reasonId : undefined}
      onClick={remove}
    >
      {archived ? 'Delete permanently…' : 'Remove'}
    </button>
  );
}

interface RowProps {
  agent: Agent;
  lifecycle: AgentLifecycle;
  onOpenAgent: (id: string) => void;
}

/** The default agent's reason for Remove being off, the archived status and the last failure. */
function RowNotes({ agent, lifecycle, reasonId }: RemoveProps) {
  const error = lifecycle.errorFor(agent.id);
  return (
    <>
      {agent.id === lifecycle.defaultAgentId && (
        <p id={reasonId} className="settings-help">
          {DEFAULT_AGENT_REASON}
        </p>
      )}
      <p className="system-status" role="status">
        {agent.status === 'archived' ? `${formatHandle(agent.handle)} is archived.` : ''}
      </p>
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
    </>
  );
}

function AgentRow({ agent, lifecycle, onOpenAgent }: RowProps) {
  const reasonId = useId();
  const headingId = `your-agent-${agent.id}`;
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h3 id={headingId} className="system-card-title">
          {formatHandle(agent.handle)}{' '}
          {agent.status === 'archived' && <span className="system-badge">Archived</span>}
        </h3>
        {agent.title && <p className="system-text">{agent.title}</p>}
        {agent.description && <p className="system-description">{agent.description}</p>}
        <div className="app-actions">
          <button type="button" className="button button-sm" onClick={() => onOpenAgent(agent.id)}>
            Open
          </button>
          <RemoveButton agent={agent} lifecycle={lifecycle} reasonId={reasonId} />
        </div>
        <RowNotes agent={agent} lifecycle={lifecycle} reasonId={reasonId} />
      </section>
    </li>
  );
}

/** Active and archived agents in one list, sorted by handle so archiving does not move a row. */
function AgentList(props: YourAgentsSectionProps & { lifecycle: AgentLifecycle }) {
  const all = [...props.agents, ...(props.archivedAgents ?? [])].sort((a, b) =>
    a.handle.localeCompare(b.handle),
  );
  return (
    <ul className="agents-page-list">
      {all.map((agent) => (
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
 * The Your agents section of the Agents page: each agent with Open and Remove, and New agent.
 * Remove archives an active agent; on an archived one it asks to delete it permanently.
 * @param props - the agents, the backend and the session callbacks.
 * @returns the section.
 */
export function YourAgentsSection(props: YourAgentsSectionProps) {
  const { heading, lifecycle } = useSection(props);
  return (
    <section className="agents-page-section" aria-labelledby={HEADING_ID}>
      <h2 ref={heading} id={HEADING_ID} tabIndex={-1} className="agents-page-heading">
        Your agents
      </h2>
      <p className="system-intro">{REMOVE_HELP}</p>
      <div className="app-actions">
        <button type="button" className="button button-primary" onClick={props.onNewAgent}>
          New agent
        </button>
      </div>
      <AgentList {...props} lifecycle={lifecycle} />
      <AgentDeleteSlot
        lifecycle={lifecycle}
        api={props.api}
        onUnauthorized={props.onUnauthorized}
      />
    </section>
  );
}
