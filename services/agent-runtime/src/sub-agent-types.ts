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

/**
 * Server-side guardrails on spawning, each counted per root task across its whole tree:
 * `maxConcurrent` bounds the sub-agents running at once, `maxTotal` the sub-agents ever created
 * (every status, every depth).
 */
export interface SubAgentLimits {
  maxConcurrent: number;
  maxDepth: number;
  maxTotal: number;
  /** Plan-task sub-agents of one plan running at once; absent means the default. */
  waveWidth?: number;
}

/** One candidate tier of a RouteModel request. */
export interface RouteTierInput {
  name: string;
  provider: string;
  model: string;
}

/** The RouteModel request fields the runtime sets (platform.v1.RouteModelRequest). */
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

/** The RouteModel response fields the runtime reads (platform.v1.RouteModelResponse). */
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

/** The model gateway's RouteModel RPC, as the Connect client exposes it. */
export interface ModelRouter {
  routeModel(req: RouteModelInput, options?: { timeoutMs?: number }): Promise<RouteModelAnswer>;
}

/** Where a sub-agent's model came from (runtime.sub_agent.model_source). */
export type ModelSourceName = 'decision' | 'rule' | 'parent';

/** The model choice stored on a new runtime.sub_agent row; null columns are unknown. */
export interface SubAgentModel {
  tier: string | null;
  provider: string | null;
  model: string | null;
  source: ModelSourceName;
  complexityHint: string | null;
  decisionMs: number | null;
  confidence: number | null;
}

/** Dependencies of the prepareSubAgent activity. */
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
  /** The VM's workspace operations; without them a spawn needing a folder of its own is refused. */
  workspaces?: WorkspaceClient;
  /** Reads the agent's VM memory for the wave width; without it the configured width applies. */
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
  /** Model gateway RouteModel; without it every sub-agent runs on its parent's model. */
  modelGateway?: ModelRouter;
  /** Receives `sub_agent.route_failed` warnings (never the brief). */
  logger?: { warn(obj: object, msg: string): void };
}

/** One granted tool of a ceiling, as stored in runtime.sub_agent.tools_ceiling. */
export interface CeilingTool {
  tool_id: string;
  actions: string[];
}

/** The spawning task. */
export interface ParentTask {
  hop: number;
  correlationId: string | null;
  threadId: string | undefined;
  delegationDepth: number;
  /** True when the task's parent task is a room task (it was delegated out of a room). */
  parentInRoom: boolean;
}

/** The sub-agent row of the spawning task, when the spawner is itself a sub-agent. */
export interface ParentSubAgent {
  id: string;
  rootTaskId: string;
  depth: number;
  ceiling: CeilingTool[];
  skills: string[];
  /** The plan and plan task the sub-agent was spawned for, when it names one. */
  planId?: string;
  planTaskId?: string;
}

/** The spawning task and its sub-agent row, if any. */
export interface Parent {
  task: ParentTask;
  sub: ParentSubAgent | undefined;
}

/** Limits applied when the deps carry none. */
export const SUB_AGENT_DEFAULTS: SubAgentLimits = {
  maxConcurrent: DEFAULT_SUB_AGENT_MAX_CONCURRENT,
  maxDepth: DEFAULT_SUB_AGENT_MAX_DEPTH,
  maxTotal: DEFAULT_SUB_AGENT_MAX_TOTAL,
};

/** Refusal text when the computer cannot give the sub-agent its own folder. */
export const ISOLATION_UNAVAILABLE =
  'workspace isolation is not available on this computer; omit isolation to share the parent workspace';

/**
 * Tool id of the first-party skills tool, as an agent holds it (`FIRST_PARTY_TOOL_SEEDS`); a
 * spawn that grants skills also grants its read action, the only way a sub-agent reads a skill.
 */
export const SKILLS_TOOL_ID = 'skills';

/** The skills tool action that returns a skill's instructions. */
export const SKILLS_READ_ACTION = 'read';

const NO_PARENT_VERSION = 'parent agent has no active version; sub-agent not started';

/** A refused prepare result with its reason. */
export const rejected = (error: string): PrepareSubAgentResult => ({ status: 'rejected', error });

/**
 * The version to pin on the sub-agent's child task (never null: the Guard refuses every call of
 * a task with no version), or the refusal when the parent has none or is gone.
 */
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

/** Hex SHA-256 of a string. */
export const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** The requested tools in canonical order (tool ids and actions sorted). */
export function canonicalTools(tools: SpawnToolInput['tools']): CeilingTool[] {
  return tools
    .map((t) => ({ tool_id: t.tool_id, actions: [...t.actions].sort() }))
    .sort((a, b) => (a.tool_id < b.tool_id ? -1 : a.tool_id > b.tool_id ? 1 : 0));
}
