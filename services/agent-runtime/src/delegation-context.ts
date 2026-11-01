import {
  DELEGATE_TOOL_INPUT_SCHEMA,
  DELEGATE_TOOL_NAME,
  DELEGATE_TOOL_REF,
} from '@magnet/runtime-contracts';
import type { AgentTool, RuntimeActivities } from '@magnet/runtime-contracts';
import type { AgentMessageDeps } from './agent-message.js';
import { collectDelegationResult } from './delegation-result.js';
import { prepareDelegation } from './delegation.js';
import type { DelegationDeps } from './delegation.js';

const TOOL_DESCRIPTION =
  "Delegate a task to one of the user's own agents and wait for its answer: the tool result is " +
  "the teammate's final answer. To work in parallel call delegate_task once per teammate in " +
  'the same turn; all results arrive before the next turn.';

/** What the activities need of the runtime: messaging deps plus the registry's getAgent. */
export interface DelegationSources {
  messaging: AgentMessageDeps | undefined;
  getAgent: DelegationDeps['agents']['getAgent'];
}

/** The built-in delegate_task tool exposed to the model when the agent has delegation targets. */
export function delegateTool(): AgentTool {
  return {
    modelName: DELEGATE_TOOL_NAME,
    toolRef: DELEGATE_TOOL_REF,
    toolId: 'magnet',
    version: 0,
    action: DELEGATE_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: DELEGATE_TOOL_INPUT_SCHEMA,
    destination: '',
    credentialHandle: '',
  };
}

/** The handle of one delegation target; undefined when it no longer resolves. */
async function handleOfTarget(
  getAgent: DelegationSources['getAgent'],
  userId: string,
  agentId: string,
): Promise<string | undefined> {
  try {
    const handle = (await getAgent({ userId, agentId })).handle;
    return handle === undefined || handle === '' ? undefined : handle;
  } catch {
    return undefined;
  }
}

/**
 * The delegate_task tool and the run-context delegation of a turn. Offered only when messaging
 * is on (Guard configured, not a room) and the agent has delegation targets that still resolve.
 * @param sources - registry getAgent.
 * @param messaging - the turn offers send_agent_message (Guard configured, thread not a room).
 * @param turn - the user, the agent (its canDelegateTo) and the tools found so far.
 * @returns the tools with delegate_task appended when offered, and the delegation handles.
 */
export async function delegationOffer(
  sources: Pick<DelegationSources, 'getAgent'>,
  messaging: boolean,
  turn: { userId: string; agent: { canDelegateTo?: string[] }; found: { tools: AgentTool[] } },
): Promise<{ tools: AgentTool[]; handles: string[] | undefined }> {
  const ids = messaging ? (turn.agent.canDelegateTo ?? []) : [];
  const found = await Promise.all(
    ids.map((id) => handleOfTarget(sources.getAgent, turn.userId, id)),
  );
  const handles = found.filter((h): h is string => h !== undefined);
  if (handles.length === 0) return { tools: turn.found.tools, handles: undefined };
  return { tools: [...turn.found.tools, delegateTool()], handles };
}

/** The delegation activities; rejecting stand-ins when messaging (Guard + resolver) is not wired. */
export function delegationActivities(
  sources: DelegationSources,
): Pick<RuntimeActivities, 'prepareDelegation' | 'collectDelegationResult'> {
  const { messaging, getAgent } = sources;
  if (messaging === undefined) {
    return {
      prepareDelegation: () =>
        Promise.resolve({ status: 'rejected', error: 'delegation is not available' }),
      collectDelegationResult: () =>
        Promise.resolve({ content: 'delegation is not available', isError: true }),
    };
  }
  const { pool, guard, agents, newId, limits, alerts } = messaging;
  return {
    prepareDelegation: prepareDelegation({
      ...{ pool, guard, newId, agents: { ...agents, getAgent } },
      ...(limits === undefined ? {} : { limits }),
      ...(alerts === undefined ? {} : { alerts }),
    }),
    collectDelegationResult: collectDelegationResult({ pool, newId, agents: { getAgent } }),
  };
}
