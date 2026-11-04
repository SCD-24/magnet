import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { fakePool } from '@magnet/db/testing';
import { createRuntimeActivities } from './activities.js';
import { AGENT, memory, TASK, USER } from './activities-fixtures.js';

const ROOMS_TOOL = {
  modelName: 'rooms_list',
  toolRef: 'rooms@1:list',
  toolId: 'rooms',
  version: 1,
  action: 'list',
  description: 'd',
  inputSchemaJson: '{"type":"object"}',
  destination: 'internal:rooms',
  credentialHandle: '',
};
const REFS = [{ toolId: 'rooms', version: 1, actions: ['list'] }];
const isRoomsQuery = (sql: string) => sql.includes('ORDER BY r.title, r.id');
const roomThread = (sql: string) => {
  if (sql.includes('FROM runtime.room WHERE')) return [{ lead_agent_id: null, archived_at: null }];
  if (sql.includes('FROM runtime.room_member')) return [{ agent_id: AGENT, wake: 'mention' }];
  return undefined;
};

/** One buildContext for TASK with the rooms tool granted and the given pool and logger. */
function build(pool: pg.Pool, logger?: { warn: (obj: object, msg: string) => void }) {
  const tools = { describeTools: vi.fn().mockResolvedValue({ tools: [ROOMS_TOOL] }) };
  const agentsWithTool = {
    getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage', tools: REFS }),
  };
  return createRuntimeActivities({
    pool,
    memory,
    agents: agentsWithTool,
    tools,
    logger,
  }).buildContext({
    userId: USER,
    agentId: AGENT,
    threadId: TASK,
  });
}

describe('buildContext rooms (solo and room turns)', () => {
  it('a solo turn carries the rooms and offers the rooms tool', async () => {
    const { pool, calls } = fakePool({
      handler: (sql) => (isRoomsQuery(sql) ? [{ id: 'R1', title: 'Launch' }] : undefined),
    });
    const out = await build(pool);
    expect(out.context.rooms).toEqual([{ id: 'R1', title: 'Launch' }]);
    expect(out.context.roomsPartial).toBeUndefined();
    expect(out.tools.map((t) => t.toolId)).toEqual(['rooms']);
    expect(calls.find((c) => isRoomsQuery(c.sql))?.params).toEqual([AGENT, 51]);
  });

  it('a room turn has neither the rooms tool nor the rooms list', async () => {
    const { pool, calls } = fakePool({ handler: roomThread });
    const out = await build(pool);
    expect(out.context.roomMembers).toBeDefined();
    expect(out.context.rooms).toBeUndefined();
    expect(out.tools).toEqual([]);
    expect(calls.some((c) => isRoomsQuery(c.sql))).toBe(false);
  });

  it('a failed lookup is logged and the turn still runs with its other tools', async () => {
    const { pool } = fakePool({
      handler: (sql) => (isRoomsQuery(sql) ? new Error('db down') : undefined),
    });
    const logger = { warn: vi.fn() };
    const out = await build(pool, logger);
    expect(out.context.rooms).toBeUndefined();
    expect(out.tools.map((t) => t.toolId)).toEqual(['rooms']);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'rooms.lookup_failed', agentId: AGENT }),
      expect.any(String),
    );
  });

  it.each([
    [50, false],
    [51, true],
  ])(
    'caps the list at 50 rooms and marks it partial past the cap (%i rooms)',
    async (n, partial) => {
      const rows = Array.from({ length: n }, (_, i) => ({ id: `R${String(i)}`, title: 'T' }));
      const { pool } = fakePool({ handler: (sql) => (isRoomsQuery(sql) ? rows : undefined) });
      const out = await build(pool);
      expect(out.context.rooms).toHaveLength(Math.min(n, 50));
      expect(out.context.roomsPartial === true).toBe(partial);
    },
  );
});
