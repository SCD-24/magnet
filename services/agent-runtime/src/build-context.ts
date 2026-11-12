import { withUserContext } from '@magnet/db';
import type { AgentTool, RuntimeActivities } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { RuntimeActivityDeps } from './activities.js';
import { contextFlags } from './context-flags.js';
import { environmentFacts, hasSkillsTool, sharedComputerSettings } from './context-environment.js';
import { memberRooms } from './context-rooms.js';
import { readRosterPage, rosterOf } from './context-roster.js';
import { delegationTargets, roomDelegationFacts } from './room-delegation.js';
import type { RoomDelegationFacts } from './room-delegation.js';
import { roomView } from './room-context.js';
import type { RosterRow } from './room-context.js';
import { loadRoom } from './room-routing.js';
import { compactTurn, ROOM_TRANSCRIPT_TURNS } from './room-transcript.js';
import { turnSetup } from './turn-setup.js';

type Ids = { userId: string; agentId: string };
type ThreadReq = Ids & { threadId: string };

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

/**
 * Recent turns and memory for a thread. A room is a thread: its woken tasks read the longer
 * transcript (see roomView for how its turns are marked).
 */
async function readThread(deps: RuntimeActivityDeps, req: ThreadReq) {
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
  req: ThreadReq,
  thread: Awaited<ReturnType<typeof readThread>>,
  ctx: { page: RosterRow[] | undefined; agent: { handle?: string } },
) {
  if (thread.room === undefined) return { turns: thread.turns };
  return roomView(deps, req, thread.room, { ...ctx, turns: thread.turns });
}

/** The agent at the definition version the task was pinned to; the active one when unpinned. */
async function loadAgent(deps: RuntimeActivityDeps, ids: Ids, taskId: string | undefined) {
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
  ids: Ids,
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

/**
 * The reads that need nothing but the request, all started together. Error precedence is the one
 * buildContext always had: the first of thread, agent and roster to fail (in time, as
 * Promise.all), and the delegation place only when those three succeed.
 */
async function firstReads(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  req: ThreadReq & { taskId: string | undefined },
) {
  const { userId, agentId, threadId, taskId } = req;
  const [[thread, agent, page], place] = await allInOrder([
    Promise.all([
      readThread(deps, { userId, agentId, threadId }),
      loadAgent(deps, { userId, agentId }, taskId),
      readRosterPage(deps, userId),
    ]),
    taskPlace(deps, messagingOn, { userId, taskId }),
  ]);
  return [thread, agent, page, place] as const;
}

/**
 * What a turn may offer: send_agent_message outside rooms, and the agents delegate_task may name
 * (none without the Guard).
 */
async function turnGates(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  turn: Parameters<typeof delegationTargets>[1],
  place: RoomDelegationFacts | undefined,
) {
  const solo = turn.room === undefined;
  const delegateTo = messagingOn ? await delegationTargets(deps, turn, place) : [];
  return { messaging: messagingOn && solo, solo, delegateTo };
}

/** The deps of one buildContext: the computer settings are read at most once per agent. */
function perTurnDeps(deps: RuntimeActivityDeps): RuntimeActivityDeps {
  const client = deps.computerRuntime;
  return client === undefined ? deps : { ...deps, computerRuntime: sharedComputerSettings(client) };
}

type First = Awaited<ReturnType<typeof firstReads>>;

/**
 * The reads that need the agent and thread: the delegation gates, then the tools and the
 * transcript view together, then the room list and the environment together (error precedence:
 * as listed).
 */
async function laterReads(
  deps: RuntimeActivityDeps,
  messagingOn: boolean,
  req: ThreadReq & { taskId: string | undefined; unattended: boolean | undefined },
  first: First,
) {
  const [thread, agent, page, place] = first;
  const ids = { userId: req.userId, agentId: req.agentId };
  const turn = { ...req, room: thread.room, canDelegateTo: agent.canDelegateTo };
  const gates = await turnGates(deps, messagingOn, turn, place);
  const [setup, view] = await allInOrder([
    turnSetup(deps, req, agent, gates),
    turnsView(deps, req, thread, { page, agent }),
  ]);
  const { found, flags } = setup;
  const [rooms, environment] = await allInOrder([
    memberRooms(deps, ids, found.tools, gates.solo),
    turnEnvironment(deps, ids, flags, found.tools, req.unattended),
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
  return async ({ userId, agentId, threadId, taskId, unattended }) => {
    const turnDeps = perTurnDeps(deps);
    const req = { userId, agentId, threadId, taskId };
    const first = await firstReads(turnDeps, messagingOn, req);
    const [thread, agent, page] = first;
    const later = await laterReads(turnDeps, messagingOn, { ...req, unattended }, first);
    const { offer, view, flags, rooms, environment } = later;
    const roster = rosterOf(page, agentId, agent, thread.room === undefined);
    return {
      context: {
        ...{ memoryItems: thread.memoryItems, ...view, ...roster },
        ...{ ...flags, ...rooms, ...environment },
      },
      ...agentFields(agent, offer.tools),
    };
  };
}
