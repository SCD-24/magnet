import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { Principals } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { registerPrincipals } from './principals.js';
import { startTestClient, unique } from './test-support.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof Principals>;

beforeAll(async () => {
  const started = await startTestClient(Principals, (r) => registerPrincipals(r, pool));
  server = started.server;
  client = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe('Principals validation', () => {
  it('rejects invalid ULIDs with InvalidArgument', async () => {
    const err = await client
      .getAgentPrincipal({ userId: 'nope', agentId: unique() })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    const err2 = await client
      .listGrants({ userId: unique(), agentId: 'bad' })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err2).code).toBe(Code.InvalidArgument);
  });
});
