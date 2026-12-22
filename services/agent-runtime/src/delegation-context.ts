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

export interface DelegationSources {
  messaging: AgentMessageDeps | undefined;
  getAgent: DelegationDeps['agents']['getAgent'];
}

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

async function handleOfTarget(
  getAgent: DelegationSources['getAgent'],
  userId: string,
  agentId: string,
  page?: readonly { id: string; handle: string }[],
): Promise<string | undefined> {
  const fromPage = page?.find((a) => a.id === agentId)?.handle;
  if (fromPage !== undefined && fromPage !== '') return fromPage;
  try {
    const handle = (await getAgent({ userId, agentId })).handle;
    return handle === undefined || handle === '' ? undefined : handle;
  } catch {
    return undefined;
  }
}

export async function delegationOffer(
  sources: Pick<DelegationSources, 'getAgent'>,
  ids: string[],
  turn: {
    userId: string;
    found: { tools: AgentTool[] };
    page?: readonly { id: string; handle: string }[];
  },
): Promise<{ tools: AgentTool[]; handles: string[] | undefined }> {
  const found = await Promise.all(
    ids.map((id) => handleOfTarget(sources.getAgent, turn.userId, id, turn.page)),
  );
  const handles = found.filter((h): h is string => h !== undefined);
  if (handles.length === 0) return { tools: turn.found.tools, handles: undefined };
  return { tools: [...turn.found.tools, delegateTool()], handles };
}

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
