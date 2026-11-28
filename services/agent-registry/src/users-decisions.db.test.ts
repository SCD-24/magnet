import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
const original = process.env.MAGNET_ADMIN_EMAILS;
const rnd = (): string => Math.random().toString(36).slice(2);
/** A cap above any approved count in the shared test database. */
const NO_CAP = 1_000_000;

beforeAll(async () => {
  const started = await startTestClient(UserDirectory, (r) => registerUsers(r, pool));
  server = started.server;
  client = started.client;
});
afterEach(() => {
  if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = original;
});
afterAll(async () => {
  await server.close();
  await pool.end();
});

const signUp = (email: string) =>
  client.ensureUser({
    issuer: 'https://issuer.test',
    subject: 's-' + rnd(),
    preferredUsername: 'acct',
    email,
    emailVerified: true,
    name: '',
    cap: NO_CAP,
  });

describe.skipIf(!hasDb)('UserDirectory.listAccountDecisions (requires DATABASE_URL)', () => {
  it('lists decisions newest first with usernames and pages with next_cursor', async () => {
    const adminEmail = `root-@example.com`;
    process.env.MAGNET_ADMIN_EMAILS = adminEmail;
    const actor = await signUp(adminEmail);
    const t = await signUp(`t-@example.com`);
    const ask = (cursor = '', limit = 50) =>
      client.listAccountDecisions({
        actorUserId: actor.userId,
        actorEmail: adminEmail,
        actorEmailVerified: true,
        limit,
        cursor,
      });
    await client.decideAccount({
      actorUserId: actor.userId,
      targetUserId: t.userId,
      approve: false,
      actorEmail: adminEmail,
      actorEmailVerified: true,
      cap: NO_CAP,
    });
    await client.decideAccount({
      actorUserId: actor.userId,
      targetUserId: t.userId,
      approve: true,
      actorEmail: adminEmail,
      actorEmailVerified: true,
      cap: NO_CAP,
    });
    const first = await ask('', 1);
    expect(first.decisions).toHaveLength(1);
    expect(first.decisions[0]).toMatchObject({
      decision: 'approved',
      adminUsername: actor.username,
      personUsername: t.username,
      adminDeleted: false,
      personDeleted: false,
    });
    expect(first.nextCursor).toBe(first.decisions[0]?.id);
    const second = await ask(first.nextCursor, 1);
    expect(second.decisions[0]).toMatchObject({ decision: 'rejected', personUsername: t.username });
    expect(second.decisions[0]?.id < (first.decisions[0]?.id ?? '')).toBe(true);
    expect(Number.isNaN(Date.parse(first.decisions[0]?.decidedAt ?? ''))).toBe(false);
  });

  it('writes no decision event for an automatic sign-in approval (v1: no row)', async () => {
    const adminEmail = `auto-@example.com`;
    process.env.MAGNET_ADMIN_EMAILS = adminEmail;
    const auto = await signUp(adminEmail);
    expect(auto.status).toBe('approved');
    const events = await pool.query(
      "SELECT 1 FROM event_log.event WHERE type IN ('account.approved','account.rejected') AND (payload->>'target' = $1 OR payload->>'actor' = $1)",
      [auto.userId],
    );
    expect(events.rowCount).toBe(0);
    const { decisions } = await client.listAccountDecisions({
      actorUserId: auto.userId,
      actorEmail: adminEmail,
      actorEmailVerified: true,
      limit: 100,
      cursor: '',
    });
    expect(decisions.some((d) => d.personUsername === auto.username && d.adminDeleted)).toBe(false);
  });
});
