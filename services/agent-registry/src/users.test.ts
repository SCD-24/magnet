import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { startTestClient } from './test-support.js';
import { registerUsers, sanitizeUsername } from './users.js';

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
