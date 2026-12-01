import { describe, expect, it } from 'vitest';
import { AGENT_TOOL_ACTIONS_MAX } from '@magnet/api-contract';
import type pg from 'pg';
import { approveAgentRequestTx } from './agent-requests.js';
import { handleName, overLimit, specOfTotal, unique } from './test-support.js';

describe('approveAgentRequestTx action total', () => {
  it('refuses a proposed spec over the limit and writes nothing', async () => {
    const total = AGENT_TOOL_ACTIONS_MAX + 1;
    // Serves only the locked pending request; any write rejects.
    const query = (sql: string): Promise<unknown> =>
      sql.includes('FOR UPDATE')
        ? Promise.resolve({ rows: [{ status: 'pending', proposed_spec: specOfTotal(total) }] })
        : Promise.reject(new Error(`unexpected query: ${sql}`));
    const approved = approveAgentRequestTx({ query } as unknown as pg.PoolClient, {
      userId: unique(),
      requestId: unique(),
      handle: handleName(),
    });
    await expect(approved).rejects.toMatchObject(overLimit(total));
  });
});
