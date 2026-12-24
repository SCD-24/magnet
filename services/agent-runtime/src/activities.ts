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

export interface RuntimeActivityDeps extends WebSearchDeps {
  pool: pg.Pool;
  memory: {
    buildContext(req: {
      userId: string;
      agentId: string;
      threadId: string;
      maxTurns?: number;
      query?: string;
      taskId?: string;
    }): Promise<{
      turns: (TranscriptTurn & { agentId?: string })[];
      memoryItems: { kind: string; content: string; scope: string }[];
      retrievalEnabled?: boolean;
      pinned?: { title: string; text: string; tainted: boolean }[];
      decisions?: { id: string; text: string; createdAt: string; taint: string[] }[];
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
      effort?: string;
      handle?: string;
      name?: string;
      description?: string;
      canDelegateTo?: string[];
      spawnDisabled?: boolean;
    }>;
    listAgents?(req: { userId: string; pageSize: number }): Promise<{
      agents: { id: string; handle: string; name?: string; description?: string }[];
    }>;
    resolveHandle?: AgentMessageDeps['agents']['resolveHandle'];
  };
  guard?: AgentMessageDeps['guard'];
  tools?: {
    describeTools(req: { userId: string; refs: ToolRef[] }): Promise<{ tools: DescribedTool[] }>;
  };
  spire?: SpireEntries;
  newId?: () => string;
  agentMessageLimits?: AgentMessageLimits;
  logger?: CapLogger;
  alerts?: AlertRecorder;
  computerConfigured?: boolean;
  filesConfigured?: boolean;
  computerRuntime?: ComputerSettingsClient & Partial<ScratchClearClient>;
  retrieval?: SkillSearchClient;
  subAgentLimits?: SubAgentLimits;
  workspaces?: WorkspaceClient;
  modelGateway?: ModelRouter;
  planRuns?: PlanRunClient;
  planRunMaxMinutes?: number;
  activityContext?: () => PlanRunActivityContext | undefined;
}

export interface PlanRunActivities {
  runPlanRun(input: RunPlanRunInput): Promise<RunPlanRunResult>;
  failPlanRun(input: FailPlanRunInput): Promise<void>;
}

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

function computerActivities(deps: RuntimeActivityDeps): PlanRunActivities & ScratchActivities {
  return { ...planRunActivities(deps), ...scratchActivities(deps.computerRuntime) };
}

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
      if (type === EVENT_TYPES.taskFailed) await closeOpenQuestions(c, newId, { userId, taskId });
    });
    return { eventId };
  };
}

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

const TERMINAL_LIST = "'done', 'failed', 'cancelled'";

const SET_TASK_STATUS = `UPDATE runtime.task SET status = $1
  WHERE id = $2
    AND (status IS NULL OR status NOT IN (${TERMINAL_LIST}) OR $1 IN (${TERMINAL_LIST}))`;

function setTaskStatusActivity(deps: RuntimeActivityDeps): RuntimeActivities['setTaskStatus'] {
  return async ({ userId, taskId, status }) => {
    await withUserContext(deps.pool, userId, (c) => c.query(SET_TASK_STATUS, [status, taskId]));
  };
}

type ServedActivities = RuntimeActivities &
  ThreadTurnActivities &
  TaskCancelActivities &
  WrapUpActivities &
  QuestionActivities &
  QuestionExpiryActivities &
  ThreadCompactActivities &
  PlanRunActivities &
  ScratchActivities;

function eventWritingActivities(deps: { pool: pg.Pool; newId: () => string }) {
  return {
    ...questionExpiryActivities(deps),
    ...threadCompactActivities(deps),
    ...wrapUpActivities(deps),
  };
}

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
