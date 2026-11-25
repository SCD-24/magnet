import { useState } from 'react';
import { ProfileConflictError } from '../agentsApi';
import { ApiError, isUnauthorized, type Agent, type Api } from '../api';
import { AgentRenameSlot, useAgentRenaming } from './agentRename';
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
  /** Records the new default agent in the session once the server has accepted it. */
  onDefaultChanged?: (agentId: string) => void;
}

/** The selection the lifecycle follows: deleting the open agent opens another one. */
export interface LifecycleSelection {
  agent: Agent;
  select: (id: string) => void;
}

/** Archive, unarchive, make-default and delete of agents, with the confirmation state of the delete dialog. */
export interface AgentLifecycle {
  defaultAgentId?: string;
  archive: (id: string) => void;
  unarchive: (id: string) => void;
  /** Makes an active agent the user's default; a failure shows through `errorFor`. */
  makeDefault: (id: string) => void;
  /** Opens the permanent-delete confirmation; only archived agents can be deleted. */
  askDelete: (id: string) => void;
  /** Agent awaiting delete confirmation, if any. */
  deleting?: Agent;
  closeDelete: () => void;
  /** Opens the rename dialog for an active agent; an archived one is ignored. */
  askRename: (id: string) => void;
  /** Agent whose rename dialog is open, if any. */
  renaming?: Agent;
  closeRename: () => void;
  /** Why the last archive or unarchive of `agentId` failed; empty when it did not. */
  errorFor: (agentId: string) => string;
  /** Called once a delete has succeeded. */
  deleted: (agent: Agent) => void;
}

const CONFLICT = 409;
const STALE_TEXT = 'This agent changed elsewhere. It has been refreshed; try again.';
const FAILED_TEXT = 'Could not update the agent. Try again.';
const DEFAULT_ARCHIVED_TEXT = 'This agent is archived, so it cannot be the default agent.';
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
  if (err instanceof ApiError && err.reason === 'agent_archived') return DEFAULT_ARCHIVED_TEXT;
  return FAILED_TEXT;
}

type Call = (agentId: string, version: number) => Promise<Agent>;

function findAgent(props: LifecycleProps, id: string): Agent | undefined {
  return [...props.agents, ...(props.archivedAgents ?? [])].find((agent) => agent.id === id);
}

interface FailureState {
  errorFor: (agentId: string) => string;
  clear: () => void;
  onFailure: (agentId: string, err: unknown) => void;
}

/** Keeps the last failure of a lifecycle call and reports it per agent. */
function useFailure(props: LifecycleProps): FailureState {
  const { onUnauthorized, onAgentPlaced } = props;
  const [failure, setFailure] = useState<Failure | undefined>(undefined);
  const onFailure = (agentId: string, err: unknown): void => {
    if (isUnauthorized(err)) return onUnauthorized();
    if (err instanceof ProfileConflictError) onAgentPlaced?.(err.agent);
    setFailure({ agentId, text: failureText(err) });
    return undefined;
  };
  const errorFor = (agentId: string): string => (failure?.agentId === agentId ? failure.text : '');
  return { errorFor, clear: () => setFailure(undefined), onFailure };
}

/** Runs archive, unarchive and make-default calls and keeps the last failure. */
function useRun(props: LifecycleProps) {
  const { errorFor, clear, onFailure } = useFailure(props);
  const run = (id: string, call: Call): void => {
    const agent = findAgent(props, id);
    if (!agent) return;
    clear();
    Promise.resolve()
      .then(() => call(agent.id, agent.version ?? 0))
      .then(
        (saved) => props.onAgentPlaced?.(saved),
        (err: unknown) => onFailure(agent.id, err),
      );
  };
  const makeDefault = (id: string): void => {
    clear();
    Promise.resolve()
      .then(() => props.api.setDefaultAgent(id))
      .then(
        (saved) => props.onDefaultChanged?.(saved.defaultAgentId),
        (err: unknown) => onFailure(id, err),
      );
  };
  return { run, makeDefault, errorFor };
}

/** Opens another agent once the open one has been deleted. */
function selectAfterDelete(
  props: LifecycleProps,
  selection: LifecycleSelection | undefined,
  id: string,
): void {
  if (selection?.agent.id !== id) return;
  const next =
    props.agents.find((a) => a.id === props.defaultAgentId) ??
    props.agents.find((a) => a.id !== id);
  if (next) selection.select(next.id);
}

/** The rename dialog's state, opened by agent id. */
function useRenameControl(props: LifecycleProps) {
  const { renaming, openRename, closeRename } = useAgentRenaming();
  return { renaming, closeRename, askRename: (id: string) => openRename(findAgent(props, id)) };
}

/** The permanent-delete confirmation's state; only archived agents can be asked about. */
function useDeleteControl(props: LifecycleProps, selection?: LifecycleSelection) {
  const [deleting, setDeleting] = useState<Agent | undefined>(undefined);
  return {
    deleting,
    askDelete: (id: string): void => {
      const agent = findAgent(props, id);
      if (agent?.status === 'archived') setDeleting(agent);
    },
    closeDelete: (): void => setDeleting(undefined),
    deleted: (agent: Agent): void => {
      props.onAgentRemoved?.(agent.id);
      setDeleting(undefined);
      selectAfterDelete(props, selection, agent.id);
    },
  };
}

/**
 * Archive, unarchive and delete state for the rail menu and the agent panel.
 * @param props - the agents, the backend and the session callbacks.
 * @param selection - the open agent and the selector; omitted where no agent is open (the
 *   Agents page).
 * @returns the lifecycle controls.
 */
export function useAgentLifecycle(
  props: LifecycleProps,
  selection?: LifecycleSelection,
): AgentLifecycle {
  const { run, makeDefault, errorFor } = useRun(props);
  return {
    ...useRenameControl(props),
    ...useDeleteControl(props, selection),
    defaultAgentId: props.defaultAgentId,
    archive: (id) => run(id, (agentId, version) => props.api.archiveAgent(agentId, version)),
    unarchive: (id) => run(id, (agentId, version) => props.api.unarchiveAgent(agentId, version)),
    makeDefault,
    errorFor,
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

/**
 * The dialogs of the agent lifecycle: the permanent-delete confirmation and the rename dialog.
 * @param props - the lifecycle, the agents, the backend and the session callbacks.
 * @returns the open dialog, or nothing.
 */
export function AgentDialogs(props: LifecycleProps & { lifecycle: AgentLifecycle }) {
  return (
    <>
      <AgentDeleteSlot {...props} />
      <AgentRenameSlot {...props} />
    </>
  );
}
