import { skillRequirementKey } from '@magnet/api-contract/skills';
import { withUserContext } from '@magnet/db';
import { EFFORT_LEVELS } from '@magnet/runtime-contracts';
import type { AgentTool, EffortLevel, RuntimeActivities } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { RuntimeActivityDeps } from './activities.js';
import { readCancelledContext, withCancelled } from './cancelled-context.js';
import { contextFlags } from './context-flags.js';
import { environmentFacts, hasSkillsTool, sharedComputerSettings } from './context-environment.js';
import { replySurface } from './context-reply-surface.js';
import { memberRooms } from './context-rooms.js';
import { routineDelivery } from './context-routine-delivery.js';
import { threadGoalField } from './context-thread-goal.js';
import { workItemsChanged } from './context-work-items.js';
import { readRosterPage, rosterOf } from './context-roster.js';
import { delegationTargets, roomDelegationFacts } from './room-delegation.js';
import type { RoomDelegationFacts } from './room-delegation.js';
import { roomView } from './room-context.js';
import type { RosterRow } from './room-context.js';
import { loadRoom } from './room-routing.js';
import { compactTurn, ROOM_TRANSCRIPT_TURNS } from './room-transcript.js';
import { loadRoutineAgent, needsRoutinePin } from './routine-pin.js';
import { subAgentTurnOf } from './sub-agent-context.js';
import type { SubAgentTurn } from './sub-agent-context.js';
import { turnSetup } from './turn-setup.js';

type Ids = { userId: string; agentId: string };
type ThreadReq = Ids & { threadId: string };
type TaskQuery = { taskId: string | undefined; query: string | undefined };
type PinnedDocs = NonNullable<
  Awaited<ReturnType<RuntimeActivityDeps['memory']['buildContext']>>['pinned']
>;

/** The longest task text sent to memory-engine to rank memory by. */
const MAX_QUERY_CHARS = 2000;

/**
 * Return the values of every promise in order, or throw the failure of the first one in array
 * order (not the first to fail in time). It throws as soon as that is decided: once a promise has
 * failed and every one listed before it has succeeded, without waiting for the later ones. A
 * handler is attached to every promise up front, so a losing failure (even one after the throw)
 * is never an unhandled rejection.
 * @param promises - the reads, in error-precedence order.
 */
export async function allInOrder<T extends readonly unknown[] | []>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  for (const p of promises) void Promise.resolve(p).catch(() => undefined);
  const values: unknown[] = [];
  for (const p of promises) values.push(await p);
  return values as { -readonly [K in keyof T]: Awaited<T[K]> };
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

/** The `effort` field of the result: the agent's level, absent when unset or unknown. */
function agentEffort(agent: { effort?: string }): { effort?: EffortLevel } {
  const effort = EFFORT_LEVELS.find((level) => level === agent.effort);
  return effort === undefined ? {} : { effort };
}

/** The task's text when it has any non-blank character; undefined otherwise. */
function usableQuery(query: string | undefined): string | undefined {
  return query === undefined || query.trim() === '' ? undefined : query;
}

/**
 * Recent turns and memory for a thread, and whether memory-engine ranks memory by relevance. A
 * room is a thread: its woken tasks read the longer transcript (see roomView for how its turns
 * are marked). The task's text (cut to MAX_QUERY_CHARS) and id are sent only when set.
 */
async function readThread(deps: RuntimeActivityDeps, req: ThreadReq & TaskQuery) {
  const { userId, agentId, threadId, taskId, query } = req;
  const room = await loadRoom(deps, userId, threadId);
  const ctx = await deps.memory.buildContext({
    ...{ userId, agentId, threadId },
    ...(room === undefined ? {} : { maxTurns: ROOM_TRANSCRIPT_TURNS }),
    ...(query === undefined ? {} : { query: query.slice(0, MAX_QUERY_CHARS) }),
    ...(taskId === undefined ? {} : { taskId }),
  });
  const retrievalEnabled = ctx.retrievalEnabled === true;
  return {
    room,
    turns: ctx.turns.map(compactTurn),
    memoryItems: ctx.memoryItems,
    retrievalEnabled,
    pinned: (ctx.pinned ?? []).map(({ title, text, tainted }) => ({ title, text, tainted })),
  };
}

/** The `pinned` context field: the agent's own turn only (a sub-agent gets none), and only when set. */
function pinnedField(own: boolean, thread: { pinned: PinnedDocs }) {
  return own && thread.pinned.length > 0 ? { pinned: thread.pinned } : {};
}

/**
 * The turns of the context: a room's attributed transcript and members, or the plain turns. A
 * task's turns (in a room too) also carry the user messages of the thread's cancelled and failed
 * tasks and, when the user stopped the work just before it, a one-line note (see
 * cancelled-context.ts). They are merged after the room's attribution, so they stay user turns.
 */
async function turnsView(
  deps: RuntimeActivityDeps,
  req: ThreadReq & { taskId: string | undefined },
  thread: Awaited<ReturnType<typeof readThread>>,
  ctx: { page: RosterRow[] | undefined; agent: { handle?: string } },
) {
  const base =
    thread.room === undefined
      ? { turns: thread.turns }
      : await roomView(deps, req, thread.room, { ...ctx, turns: thread.turns });
  if (req.taskId === undefined) return base;
  const extra = await readCancelledContext(deps.pool, { ...req, taskId: req.taskId });
  return { ...base, turns: withCancelled(base.turns, extra) };
}

/** The task's pinned definition version, its routine and its sub-agent row, read on one pool client. */
async function taskFacts(c: pg.PoolClient, taskId: string) {
  const sql = 'SELECT definition_version, routine_id FROM runtime.task WHERE id = $1';
  type Row = { definition_version: number | null; routine_id: string | null };
  const pin = await c.query<Row>(sql, [taskId]);
  return {
    pin: pin.rows[0]?.definition_version ?? undefined,
    routineId: pin.rows[0]?.routine_id ?? undefined,
    sub: await subAgentTurnOf(c, taskId),
  };
}

/**
 * The agent at the definition version the task was pinned to (the active one when unpinned), the
 * task's sub-agent row when it is a sub-agent's, and its routine when it is a routine run. A
 * routine task stamped 0 is pinned to the active version here, at its first turn (see routine-pin.ts).
 */
async function loadAgent(deps: RuntimeActivityDeps, ids: Ids, taskId: string | undefined) {
  const read = (c: pg.PoolClient) => taskFacts(c, taskId ?? '');
  const facts =
    taskId === undefined ? undefined : await withUserContext(deps.pool, ids.userId, read);
  if (taskId !== undefined && needsRoutinePin(facts)) {
    const agent = await loadRoutineAgent(deps, ids, taskId);
    return { agent, sub: facts?.sub, routineId: facts?.routineId };
  }
  const definitionVersion = facts?.pin;
  const agent = await deps.agents.getAgent({
    ...ids,
    ...(definitionVersion ? { definitionVersion } : {}),
  });
  return { agent, sub: facts?.sub, routineId: facts?.routineId };
}

type LoadedAgent = Awaited<ReturnType<typeof loadAgent>>['agent'];

/** The agent-derived fields of the buildContext result: instructions, offered tools, model (a sub-agent's stored one, else the pin), effort. */
function agentFields(agent: LoadedAgent, tools: AgentTool[], sub: SubAgentTurn | undefined) {
  return {
    ...{ instructions: agent.instructions, modelClass: agent.modelClass },
    ...{ tools, definitionVersion: agent.definitionVersion ?? '' },
    ...(sub?.model === undefined ? pinnedModel(agent) : { model: sub.model }),
    ...agentEffort(agent),
  };
}

/** The skill requirement keys of the tool actions offered this turn. */
function grantedRequirements(tools: AgentTool[]): Set<string> {
  return new Set(tools.map((t) => skillRequirementKey(t.toolId, t.action)));
}

/** What a turn's environment facts are asked with: unattended, and what the skill search needs. */
type EnvironmentAsk = ThreadReq &
  TaskQuery & { unattended: boolean | undefined; retrievalEnabled: boolean };

/**
 * The environment facts of a turn; `unattended` is set only for a task with no user present.
 * Skills are bounded by the tool actions offered this turn (a sub-agent's already within its
 * ceiling).
 */
function turnEnvironment(
  deps: RuntimeActivityDeps,
  ids: Ids,
  flags: ReturnType<typeof contextFlags>,
  tools: AgentTool[],
  asked: EnvironmentAsk,
  sub?: SubAgentTurn,
) {
  const { unattended, query, taskId, threadId, retrievalEnabled } = asked;
  const skillKeys = sub?.skills;
  return environmentFacts(deps, {
    ...ids,
    ...(skillKeys === undefined ? {} : { skillKeys }),
    ...(sub?.preloadSkills === true ? { preloadSkills: true } : {}),
    computerGuidance: flags.computerGuidance === true,
    skillsGranted: hasSkillsTool(tools),
    granted: grantedRequirements(tools),
    ...(unattended === true ? { unattended } : {}),
    ...(sub === undefined ? { query, taskId, threadId, retrievalEnabled } : {}),
  });
}

/**
 * The delegation place of a task, read from the database without waiting for the thread or the
 * agent; undefined when delegation is off or there is no task (the thread then places the turn).
 */
function taskPlace(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  ids: { userId: string; taskId: string | undefined },
): Promise<RoomDelegationFacts | undefined> {
  if (!messagingOn || ids.taskId === undefined) return Promise.resolve(undefined);
  return roomDelegationFacts(deps, ids.userId, ids.taskId);
}

/** The `subAgent` context field of a sub-agent's turn; nothing for an ordinary task. */
function subAgentField(deps: RuntimeActivityDeps, sub: SubAgentTurn | undefined) {
  if (sub === undefined) return {};
  const maxDepth = deps.subAgentLimits?.maxDepth ?? sub.depth;
  const workspace = sub.workspace === undefined ? {} : { workspace: sub.workspace };
  return { subAgent: { depth: sub.depth, maxDepth, tools: sub.ceiling, ...workspace } };
}

/**
 * The reads that need nothing but the request, all started together. Error precedence is the one
 * buildContext always had: the first of thread, agent and roster to fail (in time, as
 * Promise.all), and the delegation place only when those three succeed.
 */
async function firstReads(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  req: ThreadReq & TaskQuery,
) {
  const { userId, agentId, taskId } = req;
  const [[thread, loaded, page], place] = await allInOrder([
    Promise.all([
      readThread(deps, req),
      loadAgent(deps, { userId, agentId }, taskId),
      readRosterPage(deps, userId),
    ]),
    taskPlace(deps, messagingOn, { userId, taskId }),
  ]);
  return [thread, loaded.agent, page, place, loaded.sub, loaded.routineId] as const;
}

/**
 * What a turn may offer: send_agent_message outside rooms, the agents delegate_task may name
 * (none without the Guard, and none for a sub-agent: it only answers its parent), and whether
 * spawn_subagent may be offered: wherever agent messaging is wired, rooms and tasks delegated out
 * of a room included (the spawn switch, the reviewer, the depth and the Guard still apply).
 */
async function turnGates(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  turn: Parameters<typeof delegationTargets>[1],
  place: RoomDelegationFacts | undefined,
  isSubAgent: boolean,
) {
  const solo = turn.room === undefined;
  const delegates = messagingOn && !isSubAgent;
  const delegateTo = delegates ? await delegationTargets(deps, turn, place) : [];
  const messaging = messagingOn && solo;
  const spawn = messagingOn;
  return { messaging, solo, delegateTo, spawn, workspaces: deps.workspaces !== undefined };
}

/** The deps of one buildContext: the computer settings are read at most once per agent. */
function perTurnDeps(deps: RuntimeActivityDeps): RuntimeActivityDeps {
  const client = deps.computerRuntime;
  return client === undefined ? deps : { ...deps, computerRuntime: sharedComputerSettings(client) };
}

type First = Awaited<ReturnType<typeof firstReads>>;

/**
 * The context fields read last: a routine run's delivery, then the thread's goal, then where the
 * reply is read, then the work items others changed (an agent's own turn only; a sub-agent answers
 * its parent, not the user, and holds no items of its own).
 */
async function standingFields(
  deps: RuntimeActivityDeps,
  { userId, agentId, threadId, taskId }: ThreadReq & { taskId: string | undefined },
  routineId: string | undefined,
  own: { own: boolean; tools: AgentTool[] },
) {
  const delivery =
    routineId === undefined ? {} : await routineDelivery(deps, { userId, agentId }, routineId);
  const goal = await threadGoalField(deps, userId, threadId);
  const surface = own.own ? await replySurface(deps.pool, { userId, taskId }) : {};
  const items = own.own ? await workItemsChanged(deps, { userId, agentId, taskId }, own.tools) : {};
  return { ...delivery, ...goal, ...surface, ...items };
}

/**
 * The reads that need the agent and thread: the delegation gates, then the tools and the
 * transcript view together, then the room list and the environment together (error precedence:
 * as listed). A sub-agent starts fresh (its brief only, no transcript) and never delegates. An
 * agent with spawning disabled is never offered spawn_subagent.
 */
async function laterReads(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  req: ThreadReq & TaskQuery & { unattended: boolean | undefined },
  first: First,
) {
  const [thread, agent, page, place, sub] = first;
  const ids = { userId: req.userId, agentId: req.agentId };
  const turn = { ...req, room: thread.room, canDelegateTo: agent.canDelegateTo };
  const open = await turnGates(deps, messagingOn, turn, place, sub !== undefined);
  const allowed = agent.spawnDisabled === true ? { ...open, spawn: false } : open;
  const gates = { ...allowed, retrieval: thread.retrievalEnabled };
  const [setup, view] = await allInOrder([
    turnSetup(deps, req, agent, gates, sub),
    sub === undefined ? turnsView(deps, req, thread, { page, agent }) : { turns: [] },
  ]);
  const { found, flags } = setup;
  const asked = { ...req, retrievalEnabled: thread.retrievalEnabled };
  const [rooms, environment] = await allInOrder([
    memberRooms(deps, ids, found.tools, gates.solo),
    turnEnvironment(deps, ids, flags, found.tools, asked, sub),
  ]);
  return { offer: setup.offer, view, flags, rooms, environment };
}

/**
 * Rooms hand off by @mention: no send_agent_message tool and no teammate roster there; only the
 * room's lead is offered delegate_task, naming the other members. Reads run in three rounds, each
 * started together: the request-only reads, then the tools and the transcript view, then the
 * room list and the environment. When several reads fail, the error is the one the sequential
 * reads gave (see firstReads; in later rounds the first read listed wins).
 * @param deps - the runtime activity deps.
 * @param messagingOn - whether send_agent_message and delegation are wired.
 */
export function buildContextActivity(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
): RuntimeActivities['buildContext'] {
  return async ({ userId, agentId, threadId, taskId, unattended, query }) => {
    const turnDeps = perTurnDeps(deps);
    const req = { userId, agentId, threadId, taskId, query: usableQuery(query) };
    const first = await firstReads(turnDeps, messagingOn, req);
    const [thread, agent, page, , sub, routineId] = first;
    const later = await laterReads(turnDeps, messagingOn, { ...req, unattended }, first);
    const { offer, view, flags, rooms, environment } = later;
    // A sub-agent has no memory and no teammates (it only answers its parent); it keeps its identity.
    const own = sub === undefined;
    const ask = { userId, agentId, threadId, taskId };
    const standing = await standingFields(deps, ask, routineId, { own, tools: offer.tools });
    const roster = rosterOf(page, agentId, agent, own && thread.room === undefined);
    return {
      context: {
        ...{ memoryItems: own ? thread.memoryItems : [], ...view, ...roster },
        ...{ ...flags, ...rooms, ...environment, ...subAgentField(deps, sub) },
        ...{ ...pinnedField(own, thread), ...standing },
      },
      ...agentFields(agent, offer.tools, sub),
    };
  };
}
