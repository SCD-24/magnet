import { vi } from 'vitest';
import type pg from 'pg';
import type { RuntimeActivityDeps, ToolRef } from './activities.js';

export const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
export const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
export const MATE = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';

/** SQL fragments of the reads (room-routing, room-delegation, room-context, context-rooms). */
export const ROOM_SQL = 'FROM runtime.room WHERE';
export const MEMBERS_SQL = 'FROM runtime.room_member WHERE room_id';
export const TASK_ROOM_SQL = "e.type = 'task.created'";
export const REPLIES_SQL = "type = 'agent.reply'";

/** Resolves on the next macrotask. */
export const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A pg pool whose every query yields one macrotask, so transactions started together overlap;
 * `peak` is the most clients checked out at once, `sql` every statement in issue order.
 */
export function countingPool(
  rowsFor: (sql: string, params?: unknown[]) => unknown[] | Error = () => [],
  onQuery: (sql: string) => void = () => undefined,
) {
  const state = { open: 0, peak: 0, sql: [] as string[] };
  const query = async (sql: string, params?: unknown[]) => {
    state.sql.push(sql);
    onQuery(sql);
    await nextTurn();
    const rows = rowsFor(sql, params);
    if (rows instanceof Error) throw rows;
    return { rows, rowCount: rows.length };
  };
  const connect = () => {
    state.open += 1;
    state.peak = Math.max(state.peak, state.open);
    return Promise.resolve({ query, release: () => void (state.open -= 1) });
  };
  return { pool: { connect } as unknown as pg.Pool, state };
}

/** A room thread with this agent as lead and one other member. */
export const roomRows = (sql: string): unknown[] => {
  if (sql.includes(ROOM_SQL)) return [{ lead_agent_id: AGENT, archived_at: null }];
  if (sql.includes(MEMBERS_SQL))
    return [AGENT, MATE].map((agent_id) => ({ agent_id, wake: 'all' }));
  return [];
};

/** Activity deps over the given pool with stubbed memory, agents and tool description. */
export function baseDeps(pool: pg.Pool, refs: ToolRef[] = []): RuntimeActivityDeps {
  return {
    pool,
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
    agents: {
      getAgent: vi.fn((r: { agentId: string }) =>
        Promise.resolve({
          instructions: 'i',
          modelClass: 'triage',
          handle: `@${r.agentId}`,
          tools: refs,
        }),
      ),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      resolveHandle: vi.fn(),
    },
    guard: {} as unknown as NonNullable<RuntimeActivityDeps['guard']>,
    tools: { describeTools: vi.fn().mockResolvedValue({ tools: [] }) },
  };
}
