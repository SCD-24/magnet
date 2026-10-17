import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const FILE = '0041_computer_live_view.sql';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const TICKET_SQL = `INSERT INTO computer.view_ticket_redemption (nonce, user_id, expires_at)
  VALUES ($1, $2, now() + interval '60 seconds')`;
const SESSION_SQL = `INSERT INTO computer.view_session (session_id, user_id, agent_id)
  VALUES ($1, $2, $3)`;

const a1 = fixture('A1');
const b1 = fixture('B1');

/** Seed users A and B, agent a1 owned by A and b1 owned by B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `lv-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `lv-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

describe('0041_computer_live_view (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');

  it('is re-runnable and keeps tenant isolation on both tables', () => {
    for (const t of ['computer.view_ticket_redemption', 'computer.view_session']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
      expect(sql).toContain(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`DROP POLICY IF EXISTS tenant_isolation ON ${t};`);
    }
  });

  it('creates no role', () => {
    expect(sql).not.toMatch(/CREATE ROLE/i);
  });
});

describe.skipIf(!dbUrl)('computer live view (0041, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });

  it('redeems a nonce once and hides it from other tenants', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_computer');
      await c.query(TICKET_SQL, ['n1', A]);
      const again = await c.query(`${TICKET_SQL} ON CONFLICT (nonce) DO NOTHING RETURNING nonce`, [
        'n1',
        A,
      ]);
      expect(again.rowCount).toBe(0);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_computer');
      expect((await c.query('SELECT 1 FROM computer.view_ticket_redemption')).rowCount).toBe(0);
      await expectDenied(c, TICKET_SQL, ['n2', A], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it("scopes view sessions to the owner and the owner's agents", async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_computer');
      await c.query(SESSION_SQL, [fixture('S1'), A, a1]);
      await c.query('UPDATE computer.view_session SET last_seen_at = now()');
      await expectDenied(c, SESSION_SQL, [fixture('S2'), A, b1], PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_computer');
      expect((await c.query('SELECT 1 FROM computer.view_session')).rowCount).toBe(0);
      expect((await c.query('DELETE FROM computer.view_session')).rowCount).toBe(0);
    });
  });
});
