import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { UserDirectory } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { registerUsers, sanitizeUsername } from './users.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof UserDirectory>;

beforeAll(async () => {
  server = await startGrpcServer({
    service: 'agent-registry-test',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('agent-registry-test', 'silent'),
    routes: (r) => registerUsers(r, pool),
  });
  client = createClient(
    UserDirectory,
    createGrpcTransport({ baseUrl: `http://127.0.0.1:${server.port}` }),
  );
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe('sanitizeUsername', () => {
  it('lowercases and strips invalid characters', () => {
    expect(sanitizeUsername('Jane.Doe_X-1')).toBe('janedoex-1');
  });
  it('falls back when empty', () => {
    expect(sanitizeUsername('!!!')).toBe('user');
  });
});

describe('UserDirectory validation', () => {
  it('rejects empty identity', async () => {
    const err = await client.resolveUser({ issuer: '', subject: 's' }).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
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
