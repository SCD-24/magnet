import { withUserContext } from '@magnet/db';
import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';
import type { ToolRef } from './tool-describe.js';

export const ROOMS_TOOL_ID = 'rooms';

export const ROOMS_CONTEXT_LIMIT = 50;

const SELECT_MEMBER_ROOMS = `SELECT r.id, r.title FROM runtime.room_member m
  JOIN runtime.room r ON r.id = m.room_id
  WHERE m.agent_id = $1 AND r.archived_at IS NULL
  ORDER BY r.title, r.id LIMIT $2`;

export interface RoomsLookupDeps {
  pool: pg.Pool;
  logger?: CapLogger;
}

export function offeredRefs(refs: ToolRef[], solo: boolean): ToolRef[] {
  return solo ? refs : refs.filter((r) => r.toolId !== ROOMS_TOOL_ID);
}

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
