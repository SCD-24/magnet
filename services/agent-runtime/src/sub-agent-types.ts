import { createHash } from 'node:crypto';
import type { TaskClass } from '@magnet/guard-proto';
import type { PrepareSubAgentResult, SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { GuardClient } from './agent-message-guard.js';
import type { AlertRecorder } from './guard-error.js';
import {
  DEFAULT_SUB_AGENT_MAX_CONCURRENT,
  DEFAULT_SUB_AGENT_MAX_DEPTH,
  DEFAULT_SUB_AGENT_MAX_TOTAL,
} from './sub-agent-limits.js';
import { MissingActiveVersionError, pinnableVersionOf } from './routing-version.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';
import type { ToolRef } from './tool-describe.js';

export interface SubAgentLimits {
  maxConcurrent: number;
  maxDepth: number;
  maxTotal: number;
  waveWidth?: number;
}

export interface RouteTierInput {
  name: string;
  provider: string;
  model: string;
}

export interface RouteModelInput {
  userId: string;
  tiers: RouteTierInput[];
  decider: string;
  parentProvider: string;
  parentModel: string;
  taskClass: TaskClass;
  complexityHint: string;
  brief: string;
  grantedToolNames: string[];
  allowStronger: boolean;
}

export interface RouteModelAnswer {
  provider: string;
  model: string;
  tier: string;
  source: string;
  confidence: number;
  decisionMs: number;
  decisionInputTokens: number;
  decisionOutputTokens: number;
  decisionCostUsdMicros: bigint;
  decisionPricingKnown: boolean;
}

export interface ModelRouter {
  routeModel(req: RouteModelInput, options?: { timeoutMs?: number }): Promise<RouteModelAnswer>;
}

export type ModelSourceName = 'decision' | 'rule' | 'parent';

export interface SubAgentModel {
  tier: string | null;
  provider: string | null;
  model: string | null;
  source: ModelSourceName;
  complexityHint: string | null;
  decisionMs: number | null;
  confidence: number | null;
}

export interface SubAgentDeps {
  pool: pg.Pool;
  agents: {
    getAgent(req: { userId: string; agentId: string }): Promise<{
      tools?: ToolRef[];
      definitionVersion?: string;
      modelClass?: string;
      modelProvider?: string;
      modelId?: string;
    }>;
  };
  guard: GuardClient;
  newId: () => string;
  limits?: SubAgentLimits;
  alerts?: AlertRecorder;
  workspaces?: WorkspaceClient;
  computerRuntime?: {
    getComputerSettings(
      req: { userId: string; agentId: string },
      options: { timeoutMs: number },
    ): Promise<{
      isolated: boolean;
      memMib?: number;
      bootedMemMib?: number;
      defaultMemMib?: number;
    }>;
  };
  modelGateway?: ModelRouter;
  logger?: { warn(obj: object, msg: string): void };
}

export interface CeilingTool {
  tool_id: string;
  actions: string[];
}

export interface ParentTask {
  hop: number;
  correlationId: string | null;
  threadId: string | undefined;
  delegationDepth: number;
  parentInRoom: boolean;
}

export interface ParentSubAgent {
  id: string;
  rootTaskId: string;
  depth: number;
  ceiling: CeilingTool[];
  skills: string[];
  planId?: string;
  planTaskId?: string;
}

export interface Parent {
  task: ParentTask;
  sub: ParentSubAgent | undefined;
}

export const SUB_AGENT_DEFAULTS: SubAgentLimits = {
  maxConcurrent: DEFAULT_SUB_AGENT_MAX_CONCURRENT,
  maxDepth: DEFAULT_SUB_AGENT_MAX_DEPTH,
  maxTotal: DEFAULT_SUB_AGENT_MAX_TOTAL,
};

export const ISOLATION_UNAVAILABLE =
  'workspace isolation is not available on this computer; omit isolation to share the parent workspace';

export const SKILLS_TOOL_ID = 'skills';

export const SKILLS_READ_ACTION = 'read';

const NO_PARENT_VERSION = 'parent agent has no active version; sub-agent not started';

export const rejected = (error: string): PrepareSubAgentResult => ({ status: 'rejected', error });

export async function parentVersionOf(
  deps: Pick<SubAgentDeps, 'agents'>,
  input: { userId: string; parentAgentId: string },
): Promise<number | PrepareSubAgentResult> {
  try {
    const version = await pinnableVersionOf(deps, input.userId, input.parentAgentId);
    return version ?? rejected('unknown parent agent');
  } catch (error) {
    if (error instanceof MissingActiveVersionError) return rejected(NO_PARENT_VERSION);
    throw error;
  }
}

export const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

export function canonicalTools(tools: SpawnToolInput['tools']): CeilingTool[] {
  return tools
    .map((t) => ({ tool_id: t.tool_id, actions: [...t.actions].sort() }))
    .sort((a, b) => (a.tool_id < b.tool_id ? -1 : a.tool_id > b.tool_id ? 1 : 0));
}
