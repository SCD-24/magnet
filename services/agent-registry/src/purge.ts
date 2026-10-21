import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { z } from 'zod';
import { notFound, parseInput, ulidSchema, userIdSchema } from './common.js';

const purgeSchema = z.object({ userId: userIdSchema, agentId: ulidSchema, eventId: ulidSchema });

/**
 * Permanently delete an archived agent (registry.purge_agent): its row, definitions, handle claim,
 * deployments, evals, notification prefs and agent requests go, and an agent.deleted event is
 * appended. A second call finds nothing and is NotFound.
 * @param client - scoped client.
 * @param req - request.
 * @returns an empty PurgeAgentResponse init.
 * @throws ConnectError NotFound (unknown, another user's or already purged), FailedPrecondition
 * not_archived.
 */
export async function purgeAgentTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<Record<string, never>> {
  const { agentId, eventId } = parseInput(purgeSchema, req);
  const res = await client.query<{ outcome: string }>(
    'SELECT registry.purge_agent($1, $2) AS outcome',
    [agentId, eventId],
  );
  const outcome = res.rows[0]?.outcome;
  if (outcome === 'not_archived') throw new ConnectError('not_archived', Code.FailedPrecondition);
  if (outcome !== 'deleted') throw notFound('agent');
  return {};
}
