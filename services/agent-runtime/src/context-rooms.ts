import { withUserContext } from '@magnet/db';
import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';
import type { ToolRef } from './tool-describe.js';

/** Tool id of the first-party `rooms` tool: lists the agent's rooms and reads their messages. */
export const ROOMS_TOOL_ID = 'rooms';

/** Most rooms the context lists; a longer list is cut to this and marked partial. */
export const ROOMS_CONTEXT_LIMIT = 50;

const SELECT_MEMBER_ROOMS = `SELECT r.id, r.title FROM runtime.room_member m
  JOIN runtime.room r ON r.id = m.room_id
  WHERE m.agent_id = $1 AND r.archived_at IS NULL
  ORDER BY r.title, r.id LIMIT $2`;

/** The dependencies of the rooms lookup. */
export interface RoomsLookupDeps {
  pool: pg.Pool;
  logger?: CapLogger;
}

/**
 * The tool refs a turn may offer. The rooms tool is offered on solo turns only: a room turn must
 * not read rooms through it.
 * @param refs - the agent's tool refs.
 * @param solo - true when the thread is not a room.
 * @returns the refs to offer this turn.
 */
export function offeredRefs(refs: ToolRef[], solo: boolean): ToolRef[] {
  return solo ? refs : refs.filter((r) => r.toolId !== ROOMS_TOOL_ID);
}

/** The rooms of one agent, read in the user's context; one row past the cap tells a cut list. */
async function readMemberRooms(
  deps: RoomsLookupDeps,
  req: { userId: string; agentId: string },
): Promise<{ id: string; title: string }[]> {
  const res = await withUserContext(deps.pool, req.userId, (c) =>
    c.query<{ id: string; title: string }>(SELECT_MEMBER_ROOMS, [
      req.agentId,
      ROOMS_CONTEXT_LIMIT + 1,
    ]),
  );
  return res.rows;
}

/** Logs a failed rooms lookup; the turn runs on without the list. */
function logLookupFailure(logger: CapLogger | undefined, agentId: string, err: unknown): void {
  logger?.warn(
    {
      event: 'rooms.lookup_failed',
      agentId,
      error: err instanceof Error ? err.message : String(err),
    },
    'rooms lookup failed; the turn runs without the room list',
  );
}

/**
 * The rooms this agent is a member of, archived rooms left out, capped at ROOMS_CONTEXT_LIMIT.
 * Empty on room turns, when the rooms tool is not among the offered tools, or when the lookup
 * fails: the failure is logged and the turn runs without the list.
 * @param deps - pool and optional logger.
 * @param req - the user and the agent.
 * @param tools - the tools offered this turn.
 * @param solo - true when the thread is not a room.
 * @returns the rooms by id and title (with roomsPartial when cut), or nothing to add.
 */
export async function memberRooms(
  deps: RoomsLookupDeps,
  req: { userId: string; agentId: string },
  tools: readonly AgentTool[],
  solo: boolean,
): Promise<Pick<RunContext, 'rooms' | 'roomsPartial'>> {
  if (!solo || !tools.some((t) => t.toolId === ROOMS_TOOL_ID)) return {};
  try {
    const rows = await readMemberRooms(deps, req);
    const rooms = rows.slice(0, ROOMS_CONTEXT_LIMIT).map((r) => ({ id: r.id, title: r.title }));
    return rows.length > ROOMS_CONTEXT_LIMIT ? { rooms, roomsPartial: true } : { rooms };
  } catch (err) {
    logLookupFailure(deps.logger, req.agentId, err);
    return {};
  }
}
