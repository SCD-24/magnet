import type { Pool, PoolClient } from 'pg';

/** Runs `fn` on a client as `user`, under the migration lock (the test's owner or tx scope). */
export type Scoped = <T>(user: string, fn: (c: PoolClient) => Promise<T>) => Promise<T>;

export interface PlanRef {
  user: string;
  id: string;
}

export interface AccountRef {
  user: string;
  agents: string[];
}

export interface CleanupScope {
  owner: Scoped;
  tx: Scoped;
  plans: PlanRef[];
  accounts: AccountRef[];
  pools: Pool[];
}

/** Repo-keyed tables cleared for a plan's repository, in order. */
const REPO_TABLES = ['repo_check', 'repo_check_proposal'] as const;

/** Deletes one plan's rows, then the repository-scoped checks and settings it left behind. */
const cleanupPlan = (owner: Scoped, p: PlanRef) =>
  owner(p.user, async (c) => {
    await c.query('DELETE FROM runtime.sub_agent WHERE plan_id = $1', [p.id]);
    const keys = await c.query<{ repo_key: string }>(
      'DELETE FROM runtime.plan WHERE id = $1 RETURNING repo_key',
      [p.id],
    );
    const repoKey = keys.rows[0]?.repo_key;
    for (const table of REPO_TABLES) {
      await c.query(`DELETE FROM runtime.${table} WHERE repo_key = $1`, [repoKey]);
    }
    await c.query(`DELETE FROM runtime.dev_setting WHERE scope = 'repo' AND scope_id = $1`, [
      repoKey,
    ]);
  });

/** Deletes one account's agents and user row under the migration lock. */
const cleanupAccount = (tx: Scoped, a: AccountRef) =>
  tx(a.user, async (c) => {
    await c.query('DELETE FROM registry.agent WHERE id = ANY ($1::text[])', [a.agents]);
    await c.query('DELETE FROM registry."user" WHERE id = $1', [a.user]);
  });

/**
 * Test teardown for plan-run.db.test.ts: the plans and their repository rows (as the owner),
 * then the agents and users (under the migration lock), then the pools, in that order.
 */
export async function cleanupAfterAll(scope: CleanupScope): Promise<void> {
  for (const p of scope.plans) await cleanupPlan(scope.owner, p);
  for (const a of scope.accounts) await cleanupAccount(scope.tx, a);
  for (const pool of scope.pools) await pool.end();
}
