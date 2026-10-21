import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { startTestClient } from './test-support.js';
import { registerUsers } from './users.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof UserDirectory>;

beforeAll(async () => {
  const started = await startTestClient(UserDirectory, (r) => registerUsers(r, pool));
  server = started.server;
  client = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe.skipIf(!hasDb)('UserDirectory (requires DATABASE_URL)', () => {
  const subject = `sub-${Math.random().toString(36).slice(2)}`;
  const issuer = 'https://issuer.test';

  it('ensures then resolves a user, NotFound when unknown', async () => {
    const first = await client.ensureUser({ issuer, subject, preferredUsername: 'Test.User' });
    expect(first.created).toBe(true);
    const again = await client.ensureUser({ issuer, subject, preferredUsername: 'other' });
    expect(again.created).toBe(false);
    expect(again.userId).toBe(first.userId);
    const res = await client.resolveUser({ issuer, subject });
    expect(res.userId).toBe(first.userId);
    const err = await client
      .resolveUser({ issuer, subject: `${subject}-none` })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.NotFound);
  });
});
