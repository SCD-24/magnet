import { withUserContext } from '@magnet/db';
import type { AgentMessageLimits, AgentTool, RuntimeActivities } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { agentMessageTool, createSendAgentMessage } from './agent-message.js';
import type { CapLogger } from './agent-message-dropped.js';
import type { AgentMessageDeps } from './agent-message.js';
import { loadRoom } from './room-routing.js';
import { markUntrusted, ROOM_TRANSCRIPT_TURNS } from './room-transcript.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';
const TASK_EVENT_PREFIX = 'task.';

/** A tool reference pinned on an agent. */
export interface ToolRef {
  toolId: string;
  version: number;
  actions: string[];
}

/** One tool description returned by the tool catalog. */
export interface DescribedTool {
  modelName: string;
  toolId: string;
  version: number;
  action: string;
  toolRef: string;
  description: string;
  inputSchemaJson: string;
  destination: string;
  credentialHandle: string;
}

/** Dependencies of the runtime activities. */
export interface RuntimeActivityDeps {
  pool: pg.Pool;
  memory: {
    buildContext(req: {
      userId: string;
      agentId: string;
      threadId: string;
      /** Turns to read; the engine's default applies when unset. */
      maxTurns?: number;
    }): Promise<{
      turns: { role: string; text: string; createdAt: string }[];
      memoryItems: { kind: string; content: string; scope: string }[];
    }>;
  };
  agents: {
    getAgent(req: { userId: string; agentId: string }): Promise<{
      instructions: string;
      modelClass: string;
      definitionVersion?: string;
      tools?: ToolRef[];
      modelProvider?: string;
      modelId?: string;
    }>;
    /** Owner-scoped handle lookup; with `guard`, enables the send_agent_message tool. */
    resolveHandle?: AgentMessageDeps['agents']['resolveHandle'];
  };
  /** Policy Guard client; unset disables the send_agent_message tool. */
  guard?: AgentMessageDeps['guard'];
  tools: {
    describeTools(req: { userId: string; refs: ToolRef[] }): Promise<{ tools: DescribedTool[] }>;
  };
  newId?: () => string;
  /** Agent message caps; the contract defaults apply when unset. */
  agentMessageLimits?: AgentMessageLimits;
  /** Receives agent_message.capped warnings. */
  logger?: CapLogger;
}

function toAgentTool(t: DescribedTool): AgentTool | undefined {
  try {
    const inputSchema: unknown = JSON.parse(t.inputSchemaJson);
    return {
      modelName: t.modelName,
      toolRef: t.toolRef,
      toolId: t.toolId,
      version: t.version,
      action: t.action,
      description: t.description,
      inputSchema,
      destination: t.destination,
      credentialHandle: t.credentialHandle,
    };
  } catch {
    return undefined;
  }
}

async function resolveTools(
  deps: RuntimeActivityDeps,
  userId: string,
  refs: ToolRef[],
): Promise<AgentTool[]> {
  if (refs.length === 0) return [];
  const { tools } = await deps.tools.describeTools({ userId, refs });
  const mapped = tools.map(toAgentTool).filter((t): t is AgentTool => t !== undefined);
  const dropped = tools.length - mapped.length;
  if (dropped > 0) {
    console.warn(`buildContext: dropped ${String(dropped)} tool(s) with invalid schema`);
  }
  return mapped;
}

/** Pinned model of the agent; undefined unless both provider and id are non-empty. */
function pinnedModel(agent: {
  modelProvider?: string;
  modelId?: string;
}): { provider: string; id: string } | undefined {
  const { modelProvider: provider, modelId: id } = agent;
  return provider !== undefined && provider !== '' && id !== undefined && id !== ''
    ? { provider, id }
    : undefined;
}

/** Agent messaging is on only when both the Guard and the handle resolver are wired. */
function messagingDeps(
  deps: RuntimeActivityDeps,
  newId: () => string,
): AgentMessageDeps | undefined {
  const { guard, agents, pool, agentMessageLimits, logger } = deps;
  const resolveHandle = agents.resolveHandle?.bind(agents);
  if (guard === undefined || resolveHandle === undefined) return undefined;
  return {
    ...{ pool, guard, agents: { resolveHandle }, newId },
    ...(agentMessageLimits === undefined ? {} : { limits: agentMessageLimits }),
    ...(logger === undefined ? {} : { logger }),
  };
}

/**
 * Recent turns and memory for a thread. A room is a thread: its woken tasks read the longer
 * transcript, with agents' text marked untrusted.
 */
async function readThread(
  deps: RuntimeActivityDeps,
  req: { userId: string; agentId: string; threadId: string },
) {
  const room = await loadRoom(deps, req.userId, req.threadId);
  const ctx = await deps.memory.buildContext({
    ...req,
    ...(room === undefined ? {} : { maxTurns: ROOM_TRANSCRIPT_TURNS }),
  });
  const turns = room === undefined ? ctx.turns : ctx.turns.map(markUntrusted);
  return { turns, memoryItems: ctx.memoryItems };
}

function buildContextActivity(deps: RuntimeActivityDeps): RuntimeActivities['buildContext'] {
  const messaging = messagingDeps(deps, deps.newId ?? ulid) !== undefined;
  return async ({ userId, agentId, threadId }) => {
    const [thread, agent] = await Promise.all([
      readThread(deps, { userId, agentId, threadId }),
      deps.agents.getAgent({ userId, agentId }),
    ]);
    const model = pinnedModel(agent);
    return {
      context: thread,
      instructions: agent.instructions,
      modelClass: agent.modelClass,
      tools: [
        ...(await resolveTools(deps, userId, agent.tools ?? [])),
        ...(messaging ? [agentMessageTool()] : []),
      ],
      definitionVersion: agent.definitionVersion ?? '',
      ...(model === undefined ? {} : { model }),
    };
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
    await withUserContext(deps.pool, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, $2, $3, $4, now(), $5, $6, $7)`,
        [eventId, taskId, type, JSON.stringify(payload), userId, EVENT_SOURCE, EVENT_TRUST],
      ),
    );
    return { eventId };
  };
}

/**
 * Create the activities served on the agent-runtime task queue.
 * @param deps - pool, memory, agent and tool-catalog clients, optional id generator.
 * @returns the activity implementations.
 */
export function createRuntimeActivities(deps: RuntimeActivityDeps): RuntimeActivities {
  const messaging = messagingDeps(deps, deps.newId ?? ulid);
  return {
    sendAgentMessage:
      messaging === undefined
        ? () => Promise.resolve({ status: 'rejected', error: 'agent messaging is not configured' })
        : createSendAgentMessage(messaging),
    async setTaskStatus({ userId, taskId, status }) {
      await withUserContext(deps.pool, userId, (c) =>
        c.query('UPDATE runtime.task SET status = $1 WHERE id = $2', [status, taskId]),
      );
    },
    buildContext: buildContextActivity(deps),
    appendTaskEvent: appendTaskEventActivity(deps, deps.newId ?? ulid),
  };
}
