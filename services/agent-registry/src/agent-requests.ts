import type { MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { AgentRequestSchema, ListAgentRequestsResponseSchema } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';
import { createAgentTx, loadAgent, toAgent } from './agents.js';
import type { AgentInit } from './agents.js';
import {
  effectivePageSize,
  newId,
  notFound,
  pageSchema,
  paginate,
  parseInput,
  ulidSchema,
  userIdSchema,
} from './common.js';
import { parseSpec } from './spec/validate.js';

type RequestInit = MessageInitShape<typeof AgentRequestSchema>;
type ListInit = MessageInitShape<typeof ListAgentRequestsResponseSchema>;

interface RequestRow {
  id: string;
  user_id: string;
  requested_by_agent_id: string;
  proposed_spec: unknown;
  reason: string;
  status: string;
  created_agent_id: string | null;
}

const COLUMNS =
  'id, user_id, requested_by_agent_id, proposed_spec, reason, status, created_agent_id';
const STATUSES = ['', 'pending', 'approved', 'rejected', 'expired'] as const;

const createSchema = z.object({
  userId: userIdSchema,
  requestedByAgentId: ulidSchema,
  proposedSpecJson: z.instanceof(Uint8Array),
  reason: z.string().min(1),
});
const listSchema = pageSchema.extend({ userId: userIdSchema, status: z.enum(STATUSES) });
const approveSchema = z.object({ userId: userIdSchema, requestId: ulidSchema, handle: z.string() });
const rejectSchema = z.object({ userId: userIdSchema, requestId: ulidSchema });

function toRequest(row: RequestRow): RequestInit {
  return {
    id: row.id,
    userId: row.user_id,
    requestedByAgentId: row.requested_by_agent_id,
    proposedSpecJson: new TextEncoder().encode(JSON.stringify(row.proposed_spec)),
    reason: row.reason,
    status: row.status,
    createdAgentId: row.created_agent_id ?? '',
  };
}

async function lockPending(client: pg.PoolClient, requestId: string): Promise<RequestRow> {
  const res = await client.query<RequestRow>(
    `SELECT ${COLUMNS} FROM registry.agent_request WHERE id = $1 FOR UPDATE`,
    [requestId],
  );
  const row = res.rows[0];
  if (row === undefined) throw notFound('agent request');
  if (row.status !== 'pending') {
    throw new ConnectError('request_not_pending', Code.FailedPrecondition);
  }
  return row;
}

/**
 * Record an agent's request for a new agent. Never creates an agent by itself.
 * @param client - scoped client (the user).
 * @param req - request.
 * @returns the pending AgentRequest.
 */
export async function createAgentRequestTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<RequestInit> {
  const input = parseInput(createSchema, req);
  const spec = parseSpec(input.proposedSpecJson);
  await loadAgent(client, input.requestedByAgentId);
  const res = await client.query<RequestRow>(
    `INSERT INTO registry.agent_request
       (id, user_id, requested_by_agent_id, proposed_spec, reason, status)
     VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING ${COLUMNS}`,
    [newId(), input.userId, input.requestedByAgentId, JSON.stringify(spec), input.reason],
  );
  return toRequest(res.rows[0] as RequestRow);
}

/**
 * List the user's agent requests, optionally filtered by status.
 * @param client - scoped client.
 * @param req - request.
 * @returns ListAgentRequestsResponse init.
 */
export async function listAgentRequestsTx(client: pg.PoolClient, req: unknown): Promise<ListInit> {
  const { userId, status, pageSize, pageToken } = parseInput(listSchema, req);
  const size = effectivePageSize(pageSize);
  const res = await client.query<RequestRow>(
    `SELECT ${COLUMNS} FROM registry.agent_request
     WHERE user_id = $1 AND id > $2 AND ($3 = '' OR status = $3) ORDER BY id LIMIT $4`,
    [userId, pageToken, status, size + 1],
  );
  const { page, next } = paginate(res.rows, size);
  return { requests: page.map(toRequest), nextPageToken: next };
}

/**
 * Approve a pending request: creates the agent through the same transaction function as
 * CreateAgent. The request row is locked so concurrent approvals create only one agent.
 * @param client - scoped client (the user).
 * @param req - request.
 * @returns the created Agent.
 */
export async function approveAgentRequestTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<AgentInit> {
  const { userId, requestId, handle } = parseInput(approveSchema, req);
  const row = await lockPending(client, requestId);
  const specJson = new TextEncoder().encode(JSON.stringify(row.proposed_spec));
  const agent = await createAgentTx(client, { userId, handle, specJson });
  await client.query(
    "UPDATE registry.agent_request SET status = 'approved', created_agent_id = $2 WHERE id = $1",
    [requestId, agent.id],
  );
  return toAgent(agent);
}

/**
 * Reject a pending request.
 * @param client - scoped client (the user).
 * @param req - request.
 * @returns the rejected AgentRequest.
 */
export async function rejectAgentRequestTx(
  client: pg.PoolClient,
  req: unknown,
): Promise<RequestInit> {
  const { requestId } = parseInput(rejectSchema, req);
  await lockPending(client, requestId);
  const res = await client.query<RequestRow>(
    `UPDATE registry.agent_request SET status = 'rejected' WHERE id = $1 RETURNING ${COLUMNS}`,
    [requestId],
  );
  return toRequest(res.rows[0] as RequestRow);
}
