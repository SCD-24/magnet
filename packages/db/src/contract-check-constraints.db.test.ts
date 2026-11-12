import { FIRST_PARTY_TOOL_IDS } from '@magnet/api-contract';
import { SYSTEM_GUIDANCE_KEYS } from '@magnet/api-contract/system-guidance';
import { describe, expect, it } from 'vitest';
import { asTenant, dbUrl, inTx, randomUlid } from './__fixtures__/db.js';

const GUIDANCE_SQL = `INSERT INTO runtime.user_system_guidance (user_id, key, text) VALUES ($1, $2, 'x')
  ON CONFLICT (user_id, key) DO UPDATE SET text = EXCLUDED.text`;
const TOOL_DEFAULT_SQL = `INSERT INTO runtime.user_tool_defaults (user_id, tool_id, include_in_new_agents)
  VALUES ($1, $2, true) ON CONFLICT (user_id, tool_id) DO UPDATE
  SET include_in_new_agents = EXCLUDED.include_in_new_agents`;

describe.skipIf(!dbUrl)('contract values against the SQL CHECK constraints (integration)', () => {
  it('stores every SYSTEM_GUIDANCE_KEYS and FIRST_PARTY_TOOL_IDS value', async () => {
    const user = randomUlid();
    await inTx(async (c) => {
      await asTenant(c, user);
      for (const key of SYSTEM_GUIDANCE_KEYS) await c.query(GUIDANCE_SQL, [user, key]);
      for (const id of FIRST_PARTY_TOOL_IDS) await c.query(TOOL_DEFAULT_SQL, [user, id]);
      const counts = await c.query<{ g: number; t: number }>(
        `SELECT (SELECT count(*)::int FROM runtime.user_system_guidance) AS g,
          (SELECT count(*)::int FROM runtime.user_tool_defaults) AS t`,
      );
      expect(counts.rows[0]).toEqual({
        g: SYSTEM_GUIDANCE_KEYS.length,
        t: FIRST_PARTY_TOOL_IDS.length,
      });
    });
  });
});
