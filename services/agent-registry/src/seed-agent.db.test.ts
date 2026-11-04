import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { parseSeedArgs, seedAgent } from './seed-agent.js';
import { unique } from './test-support.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
afterAll(async () => {
  await pool.end();
});

describe.skipIf(!hasDb)('seedAgent (requires DATABASE_URL)', () => {
  it('stores the default tools and their allow grants', async () => {
    const userId = unique();
    const username = `u${userId.slice(-10).toLowerCase()}`;
    await withUserContext(pool, userId, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [userId, username]),
    );
    const { agentId } = await seedAgent(
      pool,
      parseSeedArgs(['--username', username, '--suffix', 'main']),
    );
    const { tools, grants } = await withUserContext(pool, userId, async (c) => ({
      tools: (
        await c.query<{ tools: unknown }>(
          "SELECT spec->'tools' AS tools FROM registry.agent_definition WHERE agent_id = $1 AND version = 1",
          [agentId],
        )
      ).rows[0]?.tools,
      grants: (
        await c.query<{ tool_id: string; mode: string }>(
          'SELECT tool_id, mode FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
          [agentId],
        )
      ).rows,
    }));
    expect(tools).toEqual(DEFAULT_AGENT_TOOLS);
    expect(grants).toEqual([
      { tool_id: 'computer', mode: 'allow' },
      { tool_id: 'files', mode: 'allow' },
      { tool_id: 'rooms', mode: 'allow' },
      { tool_id: 'routines', mode: 'allow' },
      { tool_id: 'secrets', mode: 'allow' },
      { tool_id: 'skills', mode: 'allow' },
      { tool_id: 'web_fetch', mode: 'allow' },
      { tool_id: 'web_search', mode: 'allow' },
    ]);
  });
});
