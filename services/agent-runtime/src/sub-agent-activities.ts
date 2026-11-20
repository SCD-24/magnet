import type { RuntimeActivities } from '@magnet/runtime-contracts';
import type { RuntimeActivityDeps } from './activities.js';
import type { AgentMessageDeps } from './agent-message.js';
import { collectSubAgentResult, endSubAgents } from './sub-agent-lifecycle.js';
import { mergeSubAgentWorkspaces } from './sub-agent-merge.js';
import type { WorkspaceMergeDeps } from './sub-agent-merge.js';
import { prepareSubAgentWorkspace } from './sub-agent-workspace-prepare.js';
import type { WorkspacePrepareDeps } from './sub-agent-workspace-prepare.js';
import { prepareSubAgent } from './sub-agent.js';
import type { SubAgentDeps } from './sub-agent-types.js';

type Activities = Pick<
  RuntimeActivities,
  | 'prepareSubAgent'
  | 'collectSubAgentResult'
  | 'endSubAgents'
  | 'prepareSubAgentWorkspace'
  | 'mergeSubAgentWorkspaces'
>;

/** The prepareSubAgent stand-in when sub-agents are not configured. */
const unavailable: NonNullable<Activities['prepareSubAgent']> = () =>
  Promise.resolve({ status: 'rejected', error: 'sub-agents are not available' });

/** The prepareSubAgentWorkspace activity; it answers failed without a workspace client. */
function folderActivity(
  lifecycle: WorkspacePrepareDeps,
  logger: WorkspacePrepareDeps['logger'],
): NonNullable<Activities['prepareSubAgentWorkspace']> {
  return prepareSubAgentWorkspace(logger === undefined ? lifecycle : { ...lifecycle, logger });
}

/** The mergeSubAgentWorkspaces activity; it merges nothing without a workspace client. */
function mergeActivity(
  lifecycle: WorkspaceMergeDeps,
  logger: WorkspaceMergeDeps['logger'],
): NonNullable<Activities['mergeSubAgentWorkspaces']> {
  return mergeSubAgentWorkspaces(logger === undefined ? lifecycle : { ...lifecycle, logger });
}

/** The optional dependencies of prepareSubAgent that the activity deps carry, each only when set. */
function optionalDeps(deps: RuntimeActivityDeps): Partial<SubAgentDeps> {
  const { alerts, workspaces, modelGateway, logger, computerRuntime } = deps;
  return {
    ...(alerts === undefined ? {} : { alerts }),
    ...(workspaces === undefined ? {} : { workspaces }),
    ...(modelGateway === undefined ? {} : { modelGateway }),
    ...(logger === undefined ? {} : { logger }),
    ...(computerRuntime === undefined ? {} : { computerRuntime }),
  };
}

/**
 * The sub-agent activities; prepare refuses unless the Guard and the limits are configured, and
 * prepareSubAgentWorkspace answers failed without a workspace client.
 */
export function subAgentActivities(
  deps: RuntimeActivityDeps,
  messaging: AgentMessageDeps | undefined,
): Activities {
  const { pool, subAgentLimits: limits, guard, workspaces, logger } = deps;
  const lifecycle = { pool, ...(workspaces === undefined ? {} : { workspaces }) };
  const common = {
    collectSubAgentResult: collectSubAgentResult(lifecycle),
    endSubAgents: endSubAgents(lifecycle),
    prepareSubAgentWorkspace: folderActivity(lifecycle, logger),
    mergeSubAgentWorkspaces: mergeActivity(lifecycle, logger),
  };
  if (limits === undefined || guard === undefined || messaging === undefined) {
    return { ...common, prepareSubAgent: unavailable };
  }
  return {
    ...common,
    prepareSubAgent: prepareSubAgent({
      ...{ pool, guard, limits, newId: messaging.newId, agents: deps.agents },
      ...optionalDeps(deps),
    }),
  };
}
