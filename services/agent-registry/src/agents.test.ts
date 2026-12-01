import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_TOOL_ACTIONS_MAX } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { Agents } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { createAgentTx, registerAgents, renameHandleTx } from './agents.js';
import {
  codeOf,
  handleName,
  overLimit,
  specOfTotal,
  startTestClient,
  unique,
} from './test-support.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof Agents>;

beforeAll(async () => {
  const started = await startTestClient(Agents, (r) => registerAgents(r, pool));
  server = started.server;
  client = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe('Agents validation', () => {
  it('rejects invalid ULIDs with InvalidArgument', async () => {
    const calls = [
      client.listAgents({ userId: 'bad' }),
      client.getAgent({ userId: 'bad', agentId: unique() }),
      client.getAgent({ userId: unique(), agentId: 'bad' }),
      client.getDefaultAgent({ userId: 'bad' }),
      client.resolveHandle({ userId: 'bad', handle: 'x' }),
    ];
    for (const call of calls) {
      const err = await call.catch((e: unknown) => e);
      expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    }
  });
});

describe('renameHandleTx', () => {
  const agentId = unique();
  const clientFor = (status: string, handle: string): { query: () => Promise<unknown> } => ({
    query: () =>
      Promise.resolve({
        rows: [{ id: agentId, owner_id: unique(), handle, status, active_definition_version: 1 }],
      }),
  });
  const rename = (status: string, newHandle: string): Promise<unknown> =>
    renameHandleTx(clientFor(status, '@abc-12') as unknown as pg.PoolClient, {
      userId: unique(),
      agentId,
      newHandle,
    });

  it('refuses an archived agent with FailedPrecondition', async () => {
    expect(await codeOf(rename('archived', '@other-34'))).toBe(Code.FailedPrecondition);
    expect(await codeOf(rename('archived', '@abc-12'))).toBe(Code.FailedPrecondition);
  });

  it('treats the current handle as a no-op for an active agent', async () => {
    expect(await rename('active', '@ABC-12')).toMatchObject({ id: agentId, handle: '@abc-12' });
  });
});

describe('createAgentTx action total', () => {
  // Knows no user, so a spec that passes the checks stops at user_unknown.
  const noUser = { query: () => Promise.resolve({ rows: [] }) } as unknown as pg.PoolClient;
  const create = (total: number): Promise<unknown> =>
    createAgentTx(noUser, {
      userId: unique(),
      handle: handleName(),
      specJson: new TextEncoder().encode(JSON.stringify(specOfTotal(total))),
    });

  it('accepts exactly the most actions an agent can hold', async () => {
    await expect(create(AGENT_TOOL_ACTIONS_MAX)).rejects.toMatchObject({
      rawMessage: 'user_unknown',
    });
  });

  it('refuses one action more', async () => {
    const total = AGENT_TOOL_ACTIONS_MAX + 1;
    await expect(create(total)).rejects.toMatchObject(overLimit(total));
  });
});
