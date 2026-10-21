import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import type { AgentInit } from './agents.js';
import { parseInput, ulidSchema, userIdSchema } from './common.js';
import { requireActive } from './definition-store.js';

const unarchiveSchema = z.object({
  userId: userIdSchema,
  agentId: ulidSchema,
  expectedVersion: z.number().int().min(1),
});

/**
 * Unarchive an agent: status becomes 'active' and archived_at is cleared, so it receives work
 * again. Unarchiving an agent that is not archived is a no-op that returns it.
 * @param client - scoped client.
 * @param req - request.
 * @returns the restored Agent message init.
 * @throws ConnectError NotFound (unknown or another user's), Aborted version_conflict.
 */
export async function unarchiveAgentTx(client: pg.PoolClient, req: unknown): Promise<AgentInit> {
  const { agentId, expectedVersion } = parseInput(unarchiveSchema, req);
  const agent = await loadAgent(client, agentId, true);
  if (agent.status !== 'archived') return toAgent(agent);
  requireActive(agent.active_definition_version, expectedVersion);
  await client.query('UPDATE registry.agent SET status = $2, archived_at = NULL WHERE id = $1', [
    agentId,
    'active',
  ]);
  return toAgent(await loadAgent(client, agentId));
}
