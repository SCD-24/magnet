import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asRole } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = '0337_secrets_no_ticks_no_agents.sql';
const SQL = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
const A1 = fixture('NA1');
const A2 = fixture('NA2');
const A3 = fixture('NA3');
const B1 = fixture('NB1');
const NO_FORCE = ['runtime.user_secret', 'registry.agent', 'runtime.user_secret_host_resync'];

/** Creates user `id` as the session user, in tenant `id`. */
async function addUser(c: pg.Client, id: string): Promise<void> {
  await asTenant(c, id);
  await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, `na-${id}`]);
}

/** Adds one agent of `user`. */
async function addAgent(c: pg.Client, user: string, id: string, status = 'active') {
  await asTenant(c, user);
  await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
    id,
    user,
    status,
  ]);
}

interface Seed {
  name: string;
  host: string;
  status?: string;
  agents?: string[];
  prefixes?: string[];
}

/** Inserts one secret of `user` as the secrets writer. */
async function addSecret(c: pg.Client, user: string, s: Seed): Promise<void> {
  await asRole(c, 'platform_api_secrets', user);
  await c.query(
    `INSERT INTO runtime.user_secret (user_id, name, host, scheme, status, agent_ids, path_prefixes)
     VALUES ($1, $2, $3, 'bearer', $4, $5, $6)`,
    [user, s.name, s.host, s.status ?? 'set', s.agents ?? [], s.prefixes ?? []],
  );
}

/** The agent list of every secret of `user`, by name. */
async function agentsOf(c: pg.Client, user: string): Promise<Record<string, string[]>> {
  await asRole(c, 'platform_api_secrets', user);
  const { rows } = await c.query<{ name: string; agent_ids: string[] }>(
    'SELECT name, agent_ids FROM runtime.user_secret WHERE user_id = $1',
    [user],
  );
  return Object.fromEntries(rows.map((r) => [r.name, r.agent_ids]));
}

/** The hosts queued for `user`. */
async function queued(c: pg.Client, user: string): Promise<string[]> {
  await asRole(c, 'platform_api_secrets', user);
  const { rows } = await c.query<{ host: string }>(
    'SELECT host FROM runtime.user_secret_host_resync WHERE user_id = $1 ORDER BY host',
    [user],
  );
  return rows.map((r) => r.host);
}

/** Runs the migration again as the session user, as the migrator does. */
async function migrateAgain(c: pg.Client): Promise<void> {
  await c.query('RESET ROLE');
  await reapplyMigrationSql(c, SQL);
}

describe.skipIf(!dbUrl)('no ticks = no agents migration 0337 (integration, Refs #45 W8)', () => {
  it('ticks every current agent of the owner on a secret that lists none, and queues its host', async () => {
    await inTx(async (c) => {
      await addUser(c, A);
      await addUser(c, B);
      await addAgent(c, A, A1);
      await addAgent(c, A, A2);
      await addAgent(c, A, A3, 'archived');
      await addAgent(c, B, B1);
      await addSecret(c, A, { name: 'open', host: 'open.example.com' });
      await addSecret(c, A, { name: 'asked', host: 'asked.example.com', status: 'pending' });
      await addSecret(c, A, { name: 'gone', host: 'gone.example.com', status: 'revoked' });
      await addSecret(c, A, { name: 'mine', host: 'mine.example.com', agents: [A2] });
      await addSecret(c, B, { name: 'theirs', host: 'theirs.example.com' });
      await migrateAgain(c);
      expect(await agentsOf(c, A)).toEqual({
        open: [A1, A2].sort(),
        asked: [A1, A2].sort(),
        gone: [],
        mine: [A2],
      });
      expect(await agentsOf(c, B)).toEqual({ theirs: [B1] });
      // Only a set secret has a Vault index to rewrite.
      expect(await queued(c, A)).toEqual(['open.example.com']);
      expect(await queued(c, B)).toEqual(['theirs.example.com']);
    });
  });

  it('leaves a secret of a user with no agent as it is, and queues nothing', async () => {
    await inTx(async (c) => {
      await addUser(c, A);
      await addSecret(c, A, { name: 'lonely', host: 'lonely.example.com' });
      await migrateAgain(c);
      expect(await agentsOf(c, A)).toEqual({ lonely: [] });
      expect(await queued(c, A)).toEqual([]);
    });
  });

  it('keeps who is served by which secret: an agent ticked on a secret with the same route is left out', async () => {
    await inTx(async (c) => {
      await addUser(c, A);
      await addAgent(c, A, A1);
      await addAgent(c, A, A2);
      const host = 'shared.example.com';
      await addSecret(c, A, { name: 'for-a1', host, agents: [A1] });
      await addSecret(c, A, { name: 'default', host });
      // A prefix secret of another route does not exclude anyone.
      await addSecret(c, A, { name: 'repo', host, prefixes: ['/repos/o/r'] });
      await migrateAgain(c);
      expect(await agentsOf(c, A)).toEqual({
        'for-a1': [A1],
        default: [A2],
        repo: [A1, A2].sort(),
      });
    });
  });

  it('is idempotent: a second run changes and queues nothing', async () => {
    await inTx(async (c) => {
      await addUser(c, A);
      await addAgent(c, A, A1);
      await addSecret(c, A, { name: 'open', host: 'open.example.com' });
      await migrateAgain(c);
      const first = await agentsOf(c, A);
      await asRole(c, 'platform_api_secrets', A);
      await c.query('DELETE FROM runtime.user_secret_host_resync WHERE user_id = $1', [A]);
      await migrateAgain(c);
      expect(await agentsOf(c, A)).toEqual(first);
      expect(await queued(c, A)).toEqual([]);
    });
  });

  it('restores FORCE row level security on every table it lifted it on', async () => {
    await inTx(async (c) => {
      await migrateAgain(c);
      const { rows } = await c.query<{ rel: string; forced: boolean }>(
        `SELECT oid::regclass::text AS rel, relforcerowsecurity AS forced FROM pg_class
          WHERE oid = ANY ($1::regclass[])`,
        [`{${NO_FORCE.join(',')}}`],
      );
      expect(rows).toHaveLength(NO_FORCE.length);
      expect(rows.every((r) => r.forced)).toBe(true);
    });
  });

  it('lets two secrets that list no agent share a host and a route, but not a common agent', async () => {
    await inTx(async (c) => {
      await addUser(c, A);
      await addAgent(c, A, A1);
      await migrateAgain(c);
      await addSecret(c, A, { name: 'one', host: 'two.example.com' });
      await addSecret(c, A, { name: 'two', host: 'two.example.com' });
      await addSecret(c, A, { name: 'three', host: 'two.example.com', agents: [A1] });
      await asRole(c, 'platform_api_secrets', A);
      await expectDenied(
        c,
        `INSERT INTO runtime.user_secret (user_id, name, host, scheme, agent_ids)
         VALUES ($1, 'four', 'two.example.com', 'bearer', $2)`,
        [A, [A1]],
        PG_UNIQUE_VIOLATION,
      );
    });
  });

  it('lists the queue across tenants to the secrets writer only through the function, and a tenant sees its own rows', async () => {
    await inTx(async (c) => {
      await addUser(c, A);
      await addUser(c, B);
      await addAgent(c, A, A1);
      await addAgent(c, B, B1);
      await addSecret(c, A, { name: 'open', host: 'a.example.com' });
      await addSecret(c, B, { name: 'open', host: 'b.example.com' });
      await migrateAgain(c);
      await asRole(c, 'platform_api_secrets', A);
      const seen = await c.query<{ user_id: string }>(
        'SELECT user_id FROM runtime.user_secret_host_resync',
      );
      expect(seen.rows.map((r) => r.user_id)).toEqual([A]);
      await asTenant(c, '');
      const all = await c.query<{ user_id: string; host: string }>(
        'SELECT user_id, host FROM runtime.user_secret_resync_pending(100)',
      );
      const mine = all.rows.filter((r) => [A, B].includes(r.user_id));
      expect(mine.map((r) => r.host).sort()).toEqual(['a.example.com', 'b.example.com']);
    });
  });
});
