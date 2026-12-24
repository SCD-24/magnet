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

type Decisions = NonNullable<
  Awaited<ReturnType<RuntimeActivityDeps['memory']['buildContext']>>['decisions']
>;

const MAX_QUERY_CHARS = 2000;

export async function allInOrder<T extends readonly unknown[] | []>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  for (const p of promises) void Promise.resolve(p).catch(() => undefined);
  const values: unknown[] = [];
  for (const p of promises) values.push(await p);
  return values as { -readonly [K in keyof T]: Awaited<T[K]> };
}

function pinnedModel(agent: { modelProvider?: string; modelId?: string }): {
  model?: { provider: string; id: string };
} {
  const { modelProvider: provider, modelId: id } = agent;
  return provider !== undefined && provider !== '' && id !== undefined && id !== ''
    ? { model: { provider, id } }
    : {};
}

function agentEffort(agent: { effort?: string }): { effort?: EffortLevel } {
  const effort = EFFORT_LEVELS.find((level) => level === agent.effort);
  return effort === undefined ? {} : { effort };
}

function usableQuery(query: string | undefined): string | undefined {
  return query === undefined || query.trim() === '' ? undefined : query;
}

function toTranscriptTurn(
  turn: Awaited<ReturnType<RuntimeActivityDeps['memory']['buildContext']>>['turns'][number],
) {
  const { agentId, ...rest } = turn;
  const author =
    rest.role === 'agent' && agentId !== undefined && agentId !== ''
      ? { authorAgentId: agentId }
      : {};
  return compactTurn({ ...rest, ...author });
}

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
    turns: ctx.turns.map(toTranscriptTurn),
    memoryItems: ctx.memoryItems,
    retrievalEnabled,
    pinned: (ctx.pinned ?? []).map(({ title, text, tainted }) => ({ title, text, tainted })),
    decisions: (ctx.decisions ?? []).map(({ id, text, createdAt, taint }) => ({
      ...{ id, text, createdAt },
      taint: [...taint],
    })),
  };
}

function pinnedField(own: boolean, thread: { pinned: PinnedDocs }) {
  return own && thread.pinned.length > 0 ? { pinned: thread.pinned } : {};
}

function decisionsField(own: boolean, thread: { decisions: Decisions }) {
  return own && thread.decisions.length > 0 ? { decisions: thread.decisions } : {};
}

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

function agentFields(agent: LoadedAgent, tools: AgentTool[], sub: SubAgentTurn | undefined) {
  return {
    ...{ instructions: agent.instructions, modelClass: agent.modelClass },
    ...{ tools, definitionVersion: agent.definitionVersion ?? '' },
    ...(sub?.model === undefined ? pinnedModel(agent) : { model: sub.model }),
    ...agentEffort(agent),
  };
}

function grantedRequirements(tools: AgentTool[]): Set<string> {
  return new Set(tools.map((t) => skillRequirementKey(t.toolId, t.action)));
}

type EnvironmentAsk = ThreadReq &
  TaskQuery & { unattended: boolean | undefined; retrievalEnabled: boolean };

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

function taskPlace(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  ids: { userId: string; taskId: string | undefined },
): Promise<RoomDelegationFacts | undefined> {
  if (!messagingOn || ids.taskId === undefined) return Promise.resolve(undefined);
  return roomDelegationFacts(deps, ids.userId, ids.taskId);
}

function subAgentField(deps: RuntimeActivityDeps, sub: SubAgentTurn | undefined) {
  if (sub === undefined) return {};
  const maxDepth = deps.subAgentLimits?.maxDepth ?? sub.depth;
  const workspace = sub.workspace === undefined ? {} : { workspace: sub.workspace };
  return { subAgent: { depth: sub.depth, maxDepth, tools: sub.ceiling, ...workspace } };
}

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

function perTurnDeps(deps: RuntimeActivityDeps): RuntimeActivityDeps {
  const client = deps.computerRuntime;
  return client === undefined ? deps : { ...deps, computerRuntime: sharedComputerSettings(client) };
}

type First = Awaited<ReturnType<typeof firstReads>>;

async function standingFields(
  deps: RuntimeActivityDeps,
  { userId, agentId, threadId, taskId }: ThreadReq & { taskId: string | undefined },
  routineId: string | undefined,
  own: { own: boolean; tools: AgentTool[]; page: RosterRow[] | undefined },
) {
  if (!own.own) return {};
  const goalRead = threadGoalField(deps, userId, threadId);
  const surfaceRead = replySurface(deps.pool, { userId, taskId });
  if (routineId !== undefined) {
    const [delivery, goal, surface] = await allInOrder([
      routineDelivery(deps, { userId, agentId }, routineId),
      goalRead,
      surfaceRead,
    ]);
    const items = await workItemsChanged(deps, { userId, agentId, taskId }, own.tools, own.page);
    return { ...delivery, ...goal, ...surface, ...items };
  }
  const [goal, surface, items] = await allInOrder([
    goalRead,
    surfaceRead,
    workItemsChanged(deps, { userId, agentId, taskId }, own.tools, own.page),
  ]);
  return { ...goal, ...surface, ...items };
}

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
    turnSetup(deps, req, agent, gates, sub, page),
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
    const own = sub === undefined;
    const ask = { userId, agentId, threadId, taskId };
    const standing = await standingFields(deps, ask, routineId, { own, tools: offer.tools, page });
    const roster = rosterOf(page, agentId, agent, own && thread.room === undefined);
    return {
      context: {
        ...{ memoryItems: own ? thread.memoryItems : [], ...view, ...roster },
        ...{ ...flags, ...rooms, ...environment, ...subAgentField(deps, sub) },
        ...{ ...pinnedField(own, thread), ...decisionsField(own, thread), ...standing },
      },
      ...agentFields(agent, offer.tools, sub),
    };
  };
}
