import { withUserContext } from '@magnet/db';
import type { AgentMessageLimits, AgentTool, RuntimeActivities } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createSendAgentMessage } from './agent-message.js';
import type { CapLogger } from './agent-message-dropped.js';
import type { AgentMessageDeps } from './agent-message.js';
import { contextFlags } from './context-flags.js';
import { environmentFacts, hasSkillsTool } from './context-environment.js';
import type { ComputerSettingsClient } from './context-environment.js';
import { memberRooms } from './context-rooms.js';
import { delegationActivities } from './delegation-context.js';
import type { AlertRecorder } from './guard-error.js';
import { readRosterPage, rosterOf } from './context-roster.js';
import { delegationTargets } from './room-delegation.js';
import { roomView } from './room-context.js';
import type { RosterRow } from './room-context.js';
import { loadRoom } from './room-routing.js';
import { compactTurn, ROOM_TRANSCRIPT_TURNS } from './room-transcript.js';
import type { TranscriptTurn } from './room-transcript.js';
import type { SpireEntries } from './spire-entries.js';
import type { WebSearchDeps } from './web-search-gate.js';
import { threadTurnActivities } from './thread-turn.js';
import type { ThreadTurnActivities } from './thread-turn.js';
import { turnSetup } from './turn-setup.js';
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
    }): Promise<{
      turns: TranscriptTurn[];
      memoryItems: { kind: string; content: string; scope: string }[];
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
      handle?: string;
      name?: string;
      description?: string;
      canDelegateTo?: string[];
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
  /** computer-runtime client for the agent's placement; unset reports the placement as unknown. */
  computerRuntime?: ComputerSettingsClient;
}

/** The `model` field of the agent's pinned model; empty unless both provider and id are non-empty. */
function pinnedModel(agent: { modelProvider?: string; modelId?: string }): {
  model?: { provider: string; id: string };
} {
  const { modelProvider: provider, modelId: id } = agent;
  return provider !== undefined && provider !== '' && id !== undefined && id !== ''
    ? { model: { provider, id } }
    : {};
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
 * Recent turns and memory for a thread. A room is a thread: its woken tasks read the longer
 * transcript (see roomView for how its turns are marked).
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
  return { room, turns: ctx.turns.map(compactTurn), memoryItems: ctx.memoryItems };
}

/** The turns of the context: a room's attributed transcript and members, or the plain turns. */
async function turnsView(
  deps: RuntimeActivityDeps,
  req: { userId: string; agentId: string; threadId: string },
  thread: Awaited<ReturnType<typeof readThread>>,
  ctx: { page: RosterRow[] | undefined; agent: { handle?: string } },
) {
  if (thread.room === undefined) return { turns: thread.turns };
  return roomView(deps, req, thread.room, { ...ctx, turns: thread.turns });
}

/** The agent at the definition version the task was pinned to; the active one when unpinned. */
async function loadAgent(
  deps: RuntimeActivityDeps,
  ids: { userId: string; agentId: string },
  taskId: string | undefined,
) {
  const sql = 'SELECT definition_version FROM runtime.task WHERE id = $1';
  const pin = (c: pg.PoolClient) => c.query<{ definition_version: number | null }>(sql, [taskId]);
  const found =
    taskId === undefined ? undefined : await withUserContext(deps.pool, ids.userId, pin);
  const definitionVersion = found?.rows[0]?.definition_version ?? undefined;
  return deps.agents.getAgent({ ...ids, ...(definitionVersion ? { definitionVersion } : {}) });
}

/** The agent-derived fields of the buildContext result: instructions, offered tools, pinned model. */
function agentFields(agent: Awaited<ReturnType<typeof loadAgent>>, tools: AgentTool[]) {
  return {
    ...{ instructions: agent.instructions, modelClass: agent.modelClass },
    ...{ tools, definitionVersion: agent.definitionVersion ?? '' },
    ...pinnedModel(agent),
  };
}

/** The environment facts of a turn; `unattended` is set only for a task with no user present. */
function turnEnvironment(
  deps: RuntimeActivityDeps,
  ids: { userId: string; agentId: string },
  flags: ReturnType<typeof contextFlags>,
  tools: AgentTool[],
  unattended: boolean | undefined,
) {
  return environmentFacts(deps, {
    ...ids,
    computerGuidance: flags.computerGuidance === true,
    skillsGranted: hasSkillsTool(tools),
    ...(unattended === true ? { unattended } : {}),
  });
}

/**
 * What a turn may offer: send_agent_message outside rooms, and the agents delegate_task may name
 * (none without the Guard).
 */
async function turnGates(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  turn: Parameters<typeof delegationTargets>[1],
) {
  const solo = turn.room === undefined;
  const delegateTo = messagingOn ? await delegationTargets(deps, turn) : [];
  return { messaging: messagingOn && solo, solo, delegateTo };
}

/**
 * Rooms hand off by @mention: no send_agent_message tool and no teammate roster there; only the
 * room's lead is offered delegate_task, naming the other members.
 */
function buildContextActivity(deps: RuntimeActivityDeps): RuntimeActivities['buildContext'] {
  const messagingOn = messagingDeps(deps, deps.newId ?? ulid) !== undefined;
  return async ({ userId, agentId, threadId, taskId, unattended }) => {
    const req = { userId, agentId, threadId };
    const [thread, agent, page] = await Promise.all([
      readThread(deps, req),
      loadAgent(deps, { userId, agentId }, taskId),
      readRosterPage(deps, userId),
    ]);
    const turn = { ...req, taskId, room: thread.room, canDelegateTo: agent.canDelegateTo };
    const gates = await turnGates(deps, messagingOn, turn);
    const { found, offer, flags } = await turnSetup(deps, req, agent, gates);
    return {
      context: {
        memoryItems: thread.memoryItems,
        ...(await turnsView(deps, req, thread, { page, agent })),
        ...rosterOf(page, agentId, agent, thread.room === undefined),
        ...flags,
        ...(await memberRooms(deps, { userId, agentId }, found.tools, gates.solo)),
        ...(await turnEnvironment(deps, { userId, agentId }, flags, found.tools, unattended)),
      },
      ...agentFields(agent, offer.tools),
    };
  };
}

/**
 * First activity of a task run: the agent's SPIRE entry is ensured before the worker fetches its
 * SVID. A failed or timed-out registration is logged, not fatal: chat still works and the
 * worker's tools degrade to unavailable; the next task retries.
 */
function withAgentEntry(
  spire: SpireEntries | undefined,
  logger: CapLogger | undefined,
  buildContext: RuntimeActivities['buildContext'],
): RuntimeActivities['buildContext'] {
  return async (req) => {
    try {
      await spire?.ensureAgentEntry(req.agentId);
    } catch (err) {
      logger?.warn(
        {
          event: 'spire.entry.register_failed',
          agentId: req.agentId,
          error: err instanceof Error ? err.message : String(err),
        },
        'agent SPIRE entry registration failed; continuing without it',
      );
    }
    return buildContext(req);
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

/**
 * Create the activities served on the agent-runtime task queue.
 * @param deps - pool, memory, agent and tool-catalog clients, optional id generator.
 * @returns the activity implementations.
 */
export function createRuntimeActivities(
  deps: RuntimeActivityDeps,
): RuntimeActivities & ThreadTurnActivities {
  const messaging = messagingDeps(deps, deps.newId ?? ulid);
  warnDisabledTools(deps);
  return {
    ...delegationActivities({ messaging, getAgent: (r) => deps.agents.getAgent(r) }),
    ...threadTurnActivities(deps),
    sendAgentMessage:
      messaging === undefined
        ? () => Promise.resolve({ status: 'rejected', error: 'agent messaging is not available' })
        : createSendAgentMessage(messaging),
    async setTaskStatus({ userId, taskId, status }) {
      await withUserContext(deps.pool, userId, (c) =>
        c.query('UPDATE runtime.task SET status = $1 WHERE id = $2', [status, taskId]),
      );
    },
    buildContext: withAgentEntry(deps.spire, deps.logger, buildContextActivity(deps)),
    appendTaskEvent: appendTaskEventActivity(deps, deps.newId ?? ulid),
  };
}
