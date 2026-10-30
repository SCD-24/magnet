import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import type { AgentInit } from './agents.js';
import { parseInput, ulidSchema, userIdSchema } from './common.js';

const setDefaultSchema = z.object({ userId: userIdSchema, agentId: ulidSchema });

/**
 * Make an active agent owned by the user their default agent. The user row is locked first so a
 * concurrent archive (which locks the same row) cannot leave an archived default. The agent that
 * is already the default is a no-op that returns it.
 * @param client - scoped client.
 * @param req - request.
 * @returns the new default Agent message init.
 * @throws ConnectError NotFound (unknown or another user's), FailedPrecondition not_active.
 */
export async function setDefaultAgentTx(client: pg.PoolClient, req: unknown): Promise<AgentInit> {
  const { userId, agentId } = parseInput(setDefaultSchema, req);
  await client.query('SELECT 1 FROM registry."user" WHERE id = $1 FOR UPDATE', [userId]);
  const agent = await loadAgent(client, agentId);
  if (agent.status === 'archived') throw new ConnectError('not_active', Code.FailedPrecondition);
  await client.query('UPDATE registry."user" SET default_agent_id = $2 WHERE id = $1', [
    userId,
    agentId,
  ]);
  return toAgent(agent);
}
