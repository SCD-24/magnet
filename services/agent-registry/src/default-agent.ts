import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { z } from 'zod';
import { loadAgent, toAgent } from './agents.js';
import type { AgentInit } from './agents.js';
import { parseInput, ulidSchema, userIdSchema } from './common.js';

const setDefaultSchema = z.object({ userId: userIdSchema, agentId: ulidSchema });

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
