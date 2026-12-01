import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { asTenant, dbUrl, fixture, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  asRole,
  callPlan,
  createArgs,
  planTx,
  seedTask,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import { REPO_KEY } from './__fixtures__/repo-checks.js';

/**
 * 0300: plan_follow_up_ensure revokes the routine's active grant (0299) when it changes the
 * routine's cron, as routines-store does for a user edit, and leaves it alone otherwise.
 */
const MIGRATION_FILE = '0300_follow_up_ensure_revokes_grant.sql';
const U = fixture('FGA');
const AGENT = fixture('FGB');
const GRANT_ID = fixture('FGC');
const PR_URL = 'https://git.example.org/team/app/pull/9';
const CRON_30 = '*/30 * * * *';
const ENSURE_SQL = 'SELECT scheduling.plan_follow_up_ensure($1, $2, $3, 7, $4) AS r';
const SET_SQL =
  'UPDATE scheduling.routine SET enabled = $2, paused_by = $3, cron = $4 WHERE plan_id = $1';
const READ_SQL = 'SELECT id, enabled, cron FROM scheduling.routine WHERE plan_id = $1';
const GRANT_SQL = `INSERT INTO scheduling.routine_grant
  (id, user_id, routine_id, spec_hash, created_at, expires_at, commands, hosts, limits)
  VALUES ($1, $2, $3, $4, 100, 1000, '[{"tool":"exec"}]', '[]', '{}')`;
const REVOKED_SQL = 'SELECT revoked_at FROM scheduling.routine_grant WHERE id = $1';
const REVOKE_SQL = 'UPDATE scheduling.routine_grant SET revoked_at = 500 WHERE id = $1';

/** Registers the user and the agent: the routine's WITH CHECK reads registry.agent. */
async function register(c: pg.Client): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, U);
  await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [U, `fg-`]);
  const sql = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
  await c.query(sql, [AGENT, U]);
}

/** A plan of AGENT shipped in mode pr, which files its follow-up routine. Returns the plan id. */
async function shipped(c: pg.Client): Promise<string> {
  const lead = await seedTask(c, U, AGENT);
  const args = createArgs({ repo_key: REPO_KEY, tasks: [taskItem('t1')], branch: 'feature/x' });
  const { plan } = await callPlan(c, U, 'create', lead, args);
  await setTaskStatus(c, U, plan.id, 't1', 'done');
  await callPlan(c, U, 'ship', lead, { plan: plan.id, has_pr_tool: true });
  await callPlan(c, U, 'ship', lead, { plan: plan.id, result: { pr_url: PR_URL } });
  return plan.id;
}

/** Puts the plan's routine off with the 30-minute cron and gives it an active grant. */
async function offWithGrant(c: pg.Client, planId: string, pausedBy: string | null): Promise<void> {
  await asRole(c, 'scheduling_owner', U);
  await c.query(SET_SQL, [planId, false, pausedBy, CRON_30]);
  const routine = (await c.query(READ_SQL, [planId])).rows[0] as { id: string };
  await c.query(GRANT_SQL, [GRANT_ID, U, routine.id, 'a'.repeat(64)]);
}

/** Calls ensure as the plan functions do; returns the answer, the routine and the grant's state. */
async function ensure(
  c: pg.Client,
  planId: string,
  minutes: number,
): Promise<{ answer: boolean; enabled: boolean; cron: string; revokedAt: string | null }> {
  await asRole(c, 'runtime_owner', U);
  const res = await c.query<{ r: boolean }>(ENSURE_SQL, [planId, AGENT, 'team/app', minutes]);
  await asRole(c, 'scheduling_owner', U);
  const row = (await c.query(READ_SQL, [planId])).rows[0] as { enabled: boolean; cron: string };
  const grant = (await c.query(REVOKED_SQL, [GRANT_ID])).rows[0] as { revoked_at: string | null };
  return {
    answer: res.rows[0]!.r,
    enabled: row.enabled,
    cron: row.cron,
    revokedAt: grant.revoked_at,
  };
}

describe.skipIf(!dbUrl)('follow-up ensure revokes the grant (0300, integration)', () => {
  it('revokes the active grant when switching on changes the cron', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await offWithGrant(c, id, null);
      const after = await ensure(c, id, 15);
      expect(after).toMatchObject({ answer: true, enabled: true, cron: '*/15 * * * *' });
      expect(Number(after.revokedAt)).toBeGreaterThan(0);
    }));

  it('keeps the grant when switching on leaves the cron as it was', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await offWithGrant(c, id, null);
      expect(await ensure(c, id, 30)).toEqual({
        answer: true,
        enabled: true,
        cron: CRON_30,
        revokedAt: null,
      });
    }));

  it('keeps the grant of a routine the user paused, which stays off', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await offWithGrant(c, id, 'user');
      expect(await ensure(c, id, 15)).toEqual({
        answer: false,
        enabled: false,
        cron: CRON_30,
        revokedAt: null,
      });
    }));

  it('keeps the grant of a routine that is already on', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await offWithGrant(c, id, null);
      await c.query('UPDATE scheduling.routine SET enabled = true WHERE plan_id = $1', [id]);
      expect((await ensure(c, id, 15)).revokedAt).toBeNull();
    }));

  it('does not touch a grant that was already revoked', () =>
    planTx(async (c) => {
      await register(c);
      const id = await shipped(c);
      await offWithGrant(c, id, null);
      await c.query(REVOKE_SQL, [GRANT_ID]);
      expect(Number((await ensure(c, id, 15)).revokedAt)).toBe(500);
    }));

  it('re-applies twice in one transaction and still revokes', () =>
    planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await register(c);
      const id = await shipped(c);
      await offWithGrant(c, id, null);
      expect((await ensure(c, id, 60)).revokedAt).not.toBeNull();
    }));
});
