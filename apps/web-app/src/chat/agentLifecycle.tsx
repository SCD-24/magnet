import { useState } from 'react';
import { ProfileConflictError } from '../agentsApi';
import { ApiError, type Agent, type Api } from '../api';
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog';
import { DEFAULT_AGENT_REASON } from './defaultAgentReason';
import { formatHandle } from './handle';

/** The slice of ChatViewProps the agent lifecycle (archive, unarchive, delete) uses. */
export interface LifecycleProps {
  agents: Agent[];
  archivedAgents?: Agent[];
  /** The user's first agent: it can be neither archived nor deleted. */
  defaultAgentId?: string;
  api: Api;
  onUnauthorized: () => void;
  /** Files an agent the server returned under Active or Archived by its status. */
  onAgentPlaced?: (agent: Agent) => void;
  /** Drops a permanently deleted agent from the session. */
  onAgentRemoved?: (id: string) => void;
}

/** The selection the lifecycle follows: deleting the open agent opens another one. */
export interface LifecycleSelection {
  agent: Agent;
  select: (id: string) => void;
}

/** Archive, unarchive and delete of agents, with the confirmation state of the delete dialog. */
export interface AgentLifecycle {
  defaultAgentId?: string;
  archive: (id: string) => void;
  unarchive: (id: string) => void;
  /** Opens the permanent-delete confirmation; only archived agents can be deleted. */
  askDelete: (id: string) => void;
  /** Agent awaiting delete confirmation, if any. */
  deleting?: Agent;
  closeDelete: () => void;
  /** Why the last archive or unarchive of `agentId` failed; empty when it did not. */
  errorFor: (agentId: string) => string;
  /** Called once a delete has succeeded. */
  deleted: (agent: Agent) => void;
}

const CONFLICT = 409;
const STALE_TEXT = 'This agent changed elsewhere. It has been refreshed; try again.';
const FAILED_TEXT = 'Could not update the agent. Try again.';
const DELETE_FAILED_TEXT = 'Could not delete the agent. Try again.';
const NOT_ARCHIVED_TEXT =
  'This agent is no longer archived, so it cannot be deleted. Close this dialog and archive it again.';

interface Failure {
  agentId: string;
  text: string;
}

function failureText(err: unknown): string {
  if (err instanceof ProfileConflictError) return STALE_TEXT;
  if (err instanceof ApiError && err.reason === 'default_agent') return DEFAULT_AGENT_REASON;
  return FAILED_TEXT;
}

function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'unauthorized';
}

type Call = (agentId: string, version: number) => Promise<Agent>;

function findAgent(props: LifecycleProps, id: string): Agent | undefined {
  return [...props.agents, ...(props.archivedAgents ?? [])].find((agent) => agent.id === id);
}

/** Runs an archive or unarchive call for an agent and keeps the last failure. */
function useRun(props: LifecycleProps) {
  const { onUnauthorized, onAgentPlaced } = props;
  const [failure, setFailure] = useState<Failure | undefined>(undefined);
  const onFailure = (agentId: string, err: unknown): void => {
    if (isUnauthorized(err)) return onUnauthorized();
    if (err instanceof ProfileConflictError) onAgentPlaced?.(err.agent);
    setFailure({ agentId, text: failureText(err) });
    return undefined;
  };
  const run = (id: string, call: Call): void => {
    const agent = findAgent(props, id);
    if (!agent) return;
    setFailure(undefined);
    Promise.resolve()
      .then(() => call(agent.id, agent.version ?? 0))
      .then(
        (saved) => onAgentPlaced?.(saved),
        (err: unknown) => onFailure(agent.id, err),
      );
  };
  const errorFor = (agentId: string): string => (failure?.agentId === agentId ? failure.text : '');
  return { run, errorFor };
}

/** Opens another agent once the open one has been deleted. */
function selectAfterDelete(props: LifecycleProps, selection: LifecycleSelection, id: string): void {
  if (selection.agent.id !== id) return;
  const next =
    props.agents.find((a) => a.id === props.defaultAgentId) ??
    props.agents.find((a) => a.id !== id);
  if (next) selection.select(next.id);
}

/**
 * Archive, unarchive and delete state for the rail menu and the agent panel.
 * @param props - the agents, the backend and the session callbacks.
 * @param selection - the open agent and the selector.
 * @returns the lifecycle controls.
 */
export function useAgentLifecycle(
  props: LifecycleProps,
  selection: LifecycleSelection,
): AgentLifecycle {
  const { api } = props;
  const [deleting, setDeleting] = useState<Agent | undefined>(undefined);
  const { run, errorFor } = useRun(props);
  return {
    defaultAgentId: props.defaultAgentId,
    archive: (id) => run(id, (agentId, version) => api.archiveAgent(agentId, version)),
    unarchive: (id) => run(id, (agentId, version) => api.unarchiveAgent(agentId, version)),
    askDelete: (id) => {
      const agent = findAgent(props, id);
      if (agent?.status === 'archived') setDeleting(agent);
    },
    deleting,
    closeDelete: () => setDeleting(undefined),
    errorFor,
    deleted: (agent) => {
      props.onAgentRemoved?.(agent.id);
      setDeleting(undefined);
      selectAfterDelete(props, selection, agent.id);
    },
  };
}

function deleteErrorText(err: unknown): string {
  if (err instanceof ApiError && err.status === CONFLICT) {
    return err.reason === 'default_agent' ? DEFAULT_AGENT_REASON : NOT_ARCHIVED_TEXT;
  }
  return DELETE_FAILED_TEXT;
}

/**
 * The permanent-delete confirmation while an archived agent awaits it; the user types the handle.
 * @param props - the lifecycle, the backend and the unauthorized handler.
 * @returns the dialog, or nothing.
 */
export function AgentDeleteSlot(props: {
  lifecycle: AgentLifecycle;
  api: Api;
  onUnauthorized: () => void;
}) {
  const { lifecycle, api, onUnauthorized } = props;
  const agent = lifecycle.deleting;
  if (!agent) return null;
  const handle = formatHandle(agent.handle);
  return (
    <ConfirmDeleteDialog
      title="Delete agent permanently"
      name={handle}
      description={`This permanently deletes ${handle} with its conversations, routines, files and settings. Messages it posted in rooms stay. This cannot be undone.`}
      confirmLabel="Delete agent"
      remove={() => api.deleteAgentPermanently(agent.id)}
      describeError={deleteErrorText}
      onUnauthorized={onUnauthorized}
      onClose={lifecycle.closeDelete}
      onDeleted={() => lifecycle.deleted(agent)}
    />
  );
}
