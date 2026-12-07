import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type {
  AgentMessageLimits,
  FailPlanRunInput,
  RunPlanRunInput,
  RunPlanRunResult,
  RuntimeActivities,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createSendAgentMessage } from './agent-message.js';
import type { CapLogger } from './agent-message-dropped.js';
import type { AgentMessageDeps } from './agent-message.js';
import { buildContextActivity } from './build-context.js';
import type { ComputerSettingsClient } from './context-environment.js';
import type { SkillSearchClient } from './context-relevant-skills.js';
import { readControlHolderActivity } from './control-holder.js';
import { delegationActivities } from './delegation-context.js';
import { DEFAULT_PLAN_RUN_MAX_MINUTES } from './config.js';
import { createFailPlanRun, createRunPlanRun } from './plan-run.js';
import type { PlanRunActivityContext } from './plan-run.js';
import type { PlanRunClient } from './plan-run-client.js';
import type { AlertRecorder } from './guard-error.js';
import type { TranscriptTurn } from './room-transcript.js';
import type { SpireEntries } from './spire-entries.js';
import type { WebSearchDeps } from './web-search-gate.js';
import { threadTurnActivities } from './thread-turn.js';
import type { ThreadTurnActivities } from './thread-turn.js';
import { subAgentActivities } from './sub-agent-activities.js';
import type { ModelRouter, SubAgentLimits } from './sub-agent.js';
import { questionActivities } from './question-answer.js';
import type { QuestionActivities } from './question-answer.js';
import { wrapUpActivities } from './delegation-wrap-up.js';
import type { WrapUpActivities } from './delegation-wrap-up.js';
import { taskCancelActivities } from './task-cancel-record.js';
import { scratchActivities } from './task-scratch-activity.js';
import type { ScratchActivities, ScratchClearClient } from './task-scratch-activity.js';
import { threadCompactActivities } from './thread-compact-record.js';
import type { ThreadCompactActivities } from './thread-compact-record.js';
import { closeOpenQuestions, questionExpiryActivities } from './question-expiry.js';
import type { QuestionExpiryActivities } from './question-expiry.js';
import type { TaskCancelActivities } from './task-cancel-record.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';
import type { DescribedTool, ToolRef } from './tool-describe.js';

export type { DescribedTool, ToolRef } from './tool-describe.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';
const TASK_EVENT_PREFIX = 'task.';

/** Dependencies of the runtime activities. */
export interface RuntimeActivityDeps extends WebSearchDeps {
  pool: pg.Pool;
  memory: {
    buildContext(req: {
      userId: string;
      agentId: string;
      threadId: string;
      /** Turns to read; the engine's default applies when unset. */
      maxTurns?: number;
      /** The task's text, used to rank memory by relevance. */
      query?: string;
      /** The task the context is built for. */
      taskId?: string;
    }): Promise<{
      turns: TranscriptTurn[];
      memoryItems: { kind: string; content: string; scope: string }[];
      /** Whether the engine ranks memory by relevance; unset on an engine that does not say. */
      retrievalEnabled?: boolean;
      /** The agent's pinned documents, loaded whole; unset on an engine that sends none. */
      pinned?: { title: string; text: string; tainted: boolean }[];
    }>;
  };
  agents: {
    getAgent(req: { userId: string; agentId: string; definitionVersion?: number }): Promise<{
      instructions: string;
      modelClass: string;
      definitionVersion?: string;
      tools?: ToolRef[];
      modelProvider?: string;
      modelId?: string;
      /** 'low' | 'medium' | 'high'; empty or unset = the model's default. */
      effort?: string;
      handle?: string;
      name?: string;
      description?: string;
      canDelegateTo?: string[];
      spawnDisabled?: boolean;
    }>;
    /** One page of the user's agents (by handle); unset disables the teammate roster. */
    listAgents?(req: { userId: string; pageSize: number }): Promise<{
      agents: { id: string; handle: string; name?: string; description?: string }[];
    }>;
    /** Owner-scoped handle lookup; with `guard`, enables the send_agent_message tool. */
    resolveHandle?: AgentMessageDeps['agents']['resolveHandle'];
  };
  /** Policy Guard client; unset disables the send_agent_message tool. */
  guard?: AgentMessageDeps['guard'];
  /**
   * Tool catalog (tool-mcp-registry). Unset when TOOL_REGISTRY_URL is not configured (local dev):
   * agents then run without catalog tools.
   */
  tools?: {
    describeTools(req: { userId: string; refs: ToolRef[] }): Promise<{ tools: DescribedTool[] }>;
  };
  /** Registers the agent's SPIRE entry before its worker activities run; unset skips it. */
  spire?: SpireEntries;
  newId?: () => string;
  /** Agent message caps; the contract defaults apply when unset. */
  agentMessageLimits?: AgentMessageLimits;
  /** Receives agent_message.capped and computer.disabled warnings. */
  logger?: CapLogger;
  /** Receives agent_wake.guard_unauthenticated alerts from the send_agent_message Guard call. */
  alerts?: AlertRecorder;
  /**
   * True when the Computer Runtime is configured (COMPUTER_URL) and drives real VMs
   * (COMPUTER_VMS_AVAILABLE). Otherwise `computer@*` tools are
   * not offered to the model, since the worker could not carry them out.
   */
  computerConfigured?: boolean;
  /**
   * True when the Computer Runtime is configured (COMPUTER_URL); `files@*` tools need no VMs.
   * Otherwise `files@*` tools are not offered to the model.
   */
  filesConfigured?: boolean;
  /**
   * computer-runtime client for the agent's placement and for wiping an ended task's scratch
   * folder; unset reports the placement as unknown and clears nothing.
   */
  computerRuntime?: ComputerSettingsClient & Partial<ScratchClearClient>;
  /** memory-engine Retrieval client for the skill search; unset lists the skills as before. */
  retrieval?: SkillSearchClient;
  /** Sub-agent guardrails; unset disables the spawn_subagent tool. */
  subAgentLimits?: SubAgentLimits;
  /** The VM's workspace operations for isolated sub-agents; absent when the computer lacks them. */
  workspaces?: WorkspaceClient;
  /** Model gateway RouteModel for sub-agent models; unset runs sub-agents on the parent model. */
  modelGateway?: ModelRouter;
  /** The VM's plan-run operations; unset (NATIVE_DEVELOPMENT off) fails every plan run. */
  planRuns?: PlanRunClient;
  /** PLAN_RUN_MAX_MINUTES; DEFAULT_PLAN_RUN_MAX_MINUTES when unset. */
  planRunMaxMinutes?: number;
  /** The running activity's context, for the plan run's heartbeat and cancellation. */
  activityContext?: () => PlanRunActivityContext | undefined;
}

/** The plan-run activities. */
export interface PlanRunActivities {
  runPlanRun(input: RunPlanRunInput): Promise<RunPlanRunResult>;
  failPlanRun(input: FailPlanRunInput): Promise<void>;
}

/** The runPlanRun and failPlanRun activities. */
function planRunActivities(deps: RuntimeActivityDeps): PlanRunActivities {
  const { pool, planRuns, logger, activityContext } = deps;
  const maxMinutes = deps.planRunMaxMinutes ?? DEFAULT_PLAN_RUN_MAX_MINUTES;
  return {
    runPlanRun: createRunPlanRun({
      ...{ pool, maxMinutes },
      ...(planRuns === undefined ? {} : { planRuns }),
      ...(logger === undefined ? {} : { logger }),
      ...(activityContext === undefined ? {} : { activity: activityContext }),
    }),
    failPlanRun: createFailPlanRun({ pool, ...(planRuns === undefined ? {} : { planRuns }) }),
  };
}

/** The activities that act on the agent's computer: plan runs and the scratch wipe. */
function computerActivities(deps: RuntimeActivityDeps): PlanRunActivities & ScratchActivities {
  return { ...planRunActivities(deps), ...scratchActivities(deps.computerRuntime) };
}

/** Agent messaging is on only when both the Guard and the handle resolver are wired. */
function messagingDeps(
  deps: RuntimeActivityDeps,
  newId: () => string,
): AgentMessageDeps | undefined {
  const { guard, agents, pool, agentMessageLimits, logger, alerts } = deps;
  const resolveHandle = agents.resolveHandle?.bind(agents);
  if (guard === undefined || resolveHandle === undefined) return undefined;
  return {
    ...{ pool, guard, agents: { resolveHandle }, newId },
    ...(agentMessageLimits === undefined ? {} : { limits: agentMessageLimits }),
    ...(logger === undefined ? {} : { logger }),
    ...(alerts === undefined ? {} : { alerts }),
  };
}

/**
 * Ensure the agent's SPIRE entry; never throws or rejects. The call starts synchronously, and the
 * failure handler covers a synchronous throw as well as a rejection or timeout, so any failure is
 * logged once and can never become an unhandled rejection.
 */
async function ensureEntry(
  spire: SpireEntries | undefined,
  logger: CapLogger | undefined,
  agentId: string,
): Promise<void> {
  if (spire === undefined) return;
  try {
    await spire.ensureAgentEntry(agentId);
  } catch (err: unknown) {
    logger?.warn(
      {
        event: 'spire.entry.register_failed',
        agentId,
        error: err instanceof Error ? err.message : String(err),
      },
      'agent SPIRE entry registration failed; continuing without it',
    );
  }
}

/**
 * First activity of a task run: the agent's SPIRE entry is ensured on every task, before the
 * worker fetches its SVID. The ensure starts together with buildContext's first reads (none of
 * them needs the entry) and is awaited before the context is returned. A failed or timed-out
 * registration is logged, not fatal: chat still works and the worker's tools degrade to
 * unavailable; the next task retries. When buildContext fails, its error is thrown at once.
 */
function withAgentEntry(
  spire: SpireEntries | undefined,
  logger: CapLogger | undefined,
  buildContext: RuntimeActivities['buildContext'],
): RuntimeActivities['buildContext'] {
  return async (req) => {
    const ensured = ensureEntry(spire, logger, req.agentId);
    const result = await buildContext(req);
    await ensured;
    return result;
  };
}

function appendTaskEventActivity(
  deps: RuntimeActivityDeps,
  newId: () => string,
): RuntimeActivities['appendTaskEvent'] {
  return async ({ taskId, userId, type, payload }) => {
    if (!type.startsWith(TASK_EVENT_PREFIX)) {
      throw new Error('appendTaskEvent: only task.* events are allowed');
    }
    const eventId = newId();
    await withUserContext(deps.pool, userId, async (c) => {
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, $2, $3, $4, now(), $5, $6, $7)`,
        [eventId, taskId, type, JSON.stringify(payload), userId, EVENT_SOURCE, EVENT_TRUST],
      );
      // A failed task never gets its answer: close the cards of the questions it still waits on.
      if (type === EVENT_TYPES.taskFailed) await closeOpenQuestions(c, newId, { userId, taskId });
    });
    return { eventId };
  };
}

/** Log once at startup which tool families the runtime does not offer. */
function warnDisabledTools(deps: RuntimeActivityDeps): void {
  if (deps.computerConfigured !== true) {
    deps.logger?.warn(
      { event: 'computer.disabled' },
      'computer tools are not offered: COMPUTER_URL or COMPUTER_VMS_AVAILABLE is not set',
    );
  }
  if (deps.filesConfigured !== true) {
    deps.logger?.warn(
      { event: 'files.disabled' },
      'files tools are not offered: COMPUTER_URL is not set',
    );
  }
}

/** A task that ended: done, failed or cancelled (0095). Every other status is unfinished. */
const TERMINAL_LIST = "'done', 'failed', 'cancelled'";

/**
 * A finished task is never reopened: a row that is already terminal takes only another terminal
 * status. Something else may have closed it first (its parent's cleanup, its agent's deletion)
 * while its own workflow was still writing, and a task reopened then would never be closed again.
 */
const SET_TASK_STATUS = `UPDATE runtime.task SET status = $1
  WHERE id = $2
    AND (status IS NULL OR status NOT IN (${TERMINAL_LIST}) OR $1 IN (${TERMINAL_LIST}))`;

/** Record a task's status; a finished task keeps its status unless the new one is final too. */
function setTaskStatusActivity(deps: RuntimeActivityDeps): RuntimeActivities['setTaskStatus'] {
  return async ({ userId, taskId, status }) => {
    await withUserContext(deps.pool, userId, (c) => c.query(SET_TASK_STATUS, [status, taskId]));
  };
}

/** Everything the runtime serves on its task queue (the delivery activities are added in runtime.ts). */
type ServedActivities = RuntimeActivities &
  ThreadTurnActivities &
  TaskCancelActivities &
  WrapUpActivities &
  QuestionActivities &
  QuestionExpiryActivities &
  ThreadCompactActivities &
  PlanRunActivities &
  ScratchActivities;

/** Question expiry and thread compaction (they append events with their own ids), and the wrap-up request (#884 B2a). */
function eventWritingActivities(deps: { pool: pg.Pool; newId: () => string }) {
  return {
    ...questionExpiryActivities(deps),
    ...threadCompactActivities(deps),
    ...wrapUpActivities(deps),
  };
}

/**
 * Create the activities served on the agent-runtime task queue.
 * @param deps - pool, memory, agent and tool-catalog clients, optional id generator.
 * @returns the activity implementations.
 */
export function createRuntimeActivities(deps: RuntimeActivityDeps): ServedActivities {
  const messaging = messagingDeps(deps, deps.newId ?? ulid);
  warnDisabledTools(deps);
  return {
    ...delegationActivities({ messaging, getAgent: (r) => deps.agents.getAgent(r) }),
    ...threadTurnActivities(deps),
    ...taskCancelActivities(deps),
    ...questionActivities(deps),
    ...eventWritingActivities({ pool: deps.pool, newId: deps.newId ?? ulid }),
    ...subAgentActivities(deps, messaging),
    ...computerActivities(deps),
    sendAgentMessage:
      messaging === undefined
        ? () => Promise.resolve({ status: 'rejected', error: 'agent messaging is not available' })
        : createSendAgentMessage(messaging),
    setTaskStatus: setTaskStatusActivity(deps),
    readControlHolder: readControlHolderActivity(deps),
    buildContext: withAgentEntry(
      deps.spire,
      deps.logger,
      buildContextActivity(deps, messaging !== undefined),
    ),
    appendTaskEvent: appendTaskEventActivity(deps, deps.newId ?? ulid),
  };
}
