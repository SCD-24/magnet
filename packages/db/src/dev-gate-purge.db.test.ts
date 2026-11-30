import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';

const AGENT = fixture('DP1');
const REPO = 'git.example.org/team/app';
const SHA = 'a'.repeat(40);
const SHA256 = 'b'.repeat(64);
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';

type Seed = (c: pg.Client, user: string) => Promise<void>;
/** Inserts one row for `user` into runtime.`table` as the owner of the store. */
const owned =
  (sql: string, params: (user: string) => unknown[]): Seed =>
  async (c, user) => {
    await asRole(c, 'runtime_owner', user);
    await c.query(sql, params(user));
  };

const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal)
  VALUES ($1, $2, $3, '${REPO}', 'app', 'r', 'g')`;
const CHECK_SQL = `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command,
  script_sha256, approval_hash, timeout_s) VALUES ($1, '${REPO}', 'unit', 'fast', 'pnpm test', $2, $2, 600)`;
const PROPOSAL_SQL = `INSERT INTO runtime.repo_check_proposal (user_id, repo_key, approval_hash,
  check_id, tier, command, script_sha256, timeout_s, agent_id)
  VALUES ($1, '${REPO}', $2, 'unit', 'fast', 'pnpm test', $2, 600, $3)`;

const RUNTIME_TABLES: { table: string; seed: Seed }[] = [
  { table: 'repo_check', seed: owned(CHECK_SQL, (u) => [u, SHA256]) },
  { table: 'repo_check_proposal', seed: owned(PROPOSAL_SQL, (u) => [u, SHA256, AGENT]) },
  {
    table: 'dev_setting',
    seed: owned(
      `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
       VALUES ($1, 'agent', $2, 'require_gate', 'true')`,
      (u) => [u, AGENT],
    ),
  },
  {
    table: 'repo_map',
    seed: owned(
      `INSERT INTO runtime.repo_map (user_id, agent_id, repo_key, map) VALUES ($1, $2, '${REPO}', 'm')`,
      (u) => [u, AGENT],
    ),
  },
  {
    table: 'sub_agent',
    seed: owned(
      `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id, root_task_id,
         child_task_id, depth, name, brief, tools_ceiling, status, plan_id, plan_task_id)
       VALUES ($1, $2, $3, $4, $4, $5, 1, 'n', 'b', '[]', 'running', $6, 'a')`,
      (u) => [randomUlid(), u, AGENT, randomUlid(), randomUlid(), randomUlid()],
    ),
  },
  { table: 'plan', seed: owned(PLAN_SQL, (u) => [randomUlid(), u, AGENT]) },
  {
    table: 'repo_standard',
    seed: owned(
      `INSERT INTO runtime.repo_standard (user_id, repo_key, doc, doc_sha256, agent_id)
       VALUES ($1, '${REPO}', '{}', $2, $3)`,
      (u) => [u, SHA256, AGENT],
    ),
  },
  {
    table: 'thread_state',
    // As the session user: the table's WITH CHECK reads registry.agent, which runtime_owner cannot.
    seed: async (c, user) => {
      await c.query('RESET ROLE');
      await asTenant(c, user);
      await c.query(
        `INSERT INTO runtime.thread_state (thread_id, user_id, title, goal, summary)
         VALUES ($1, $2, 't', 'g', 's')`,
        [randomUlid(), user],
      );
    },
  },
  {
    table: 'feedback_report',
    seed: owned(
      `INSERT INTO runtime.feedback_report (id, user_id, kind, text) VALUES ($1, $2, 'bug', 'b')`,
      (u) => [randomUlid(), u],
    ),
  },
  {
    table: 'room_wake_replayed',
    seed: owned(
      `INSERT INTO runtime.room_wake_replayed (user_id, pause_id, source_event_id, agent_id, room_id)
       VALUES ($1, $2, $2, $3, $2)`,
      (u) => [u, randomUlid(), AGENT],
    ),
  },
];

/** Creates user `id`. */
async function addUser(c: pg.Client, id: string): Promise<void> {
  await asTenant(c, id);
  await c.query(USER_SQL, [id, `dp-${id}`]);
}

/**
 * Counts the rows of `user` in `schema.table` as the owner under `user` (the owner reads every
 * tenant's feedback reports, 0274, so the user is named too).
 */
async function count(c: pg.Client, user: string, schema: string, table: string): Promise<number> {
  const role = schema === 'policy' ? 'policy_owner' : 'runtime_owner';
  await asRole(c, role, user);
  const sql = `SELECT count(*)::int AS n FROM ${schema}.${table} WHERE user_id = $1`;
  const res = await c.query<{ n: number }>(sql, [user]);
  return res.rows[0]?.n ?? -1;
}

/** Deletes user `id` as the session user, in tenant `id`. */
async function deleteUser(c: pg.Client, id: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, id);
  await c.query('DELETE FROM registry."user" WHERE id = $1', [id]);
}

describe.skipIf(!dbUrl)('dev gate store user delete (0198, integration)', () => {
  it.each(RUNTIME_TABLES)(
    'removes the user’s rows in runtime.$table only',
    async ({ table, seed }) => {
      await planTx(async (c) => {
        await addUser(c, A);
        await addUser(c, B);
        await seed(c, A);
        await seed(c, B);
        await deleteUser(c, A);
        expect(await count(c, A, 'runtime', table)).toBe(0);
        expect(await count(c, B, 'runtime', table)).toBe(1);
      });
    },
  );

  it('removes a deleted user’s plan with its gate and children', async () => {
    await planTx(async (c) => {
      await addUser(c, A);
      const plan = randomUlid();
      await owned(PLAN_SQL, (u) => [plan, u, AGENT])(c, A);
      await c.query(
        `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses)
         VALUES ($1, $2, $3, 'passed', '[]')`,
        [plan, A, SHA],
      );
      await c.query(
        `INSERT INTO runtime.plan_note (id, plan_id, user_id, kind, text)
         VALUES ($1, $2, $3, 'note', 'n')`,
        [randomUlid(), plan, A],
      );
      await c.query(
        `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind)
         VALUES ($1, $2, $3, $4, 'verify')`,
        [randomUlid(), A, AGENT, plan],
      );
      await deleteUser(c, A);
      for (const t of ['plan_gate', 'plan_note', 'verify_run']) {
        expect(await count(c, A, 'runtime', t)).toBe(0);
      }
    });
  });

  it('removes the user’s pr_approval_setting and pr_block_notice, and restores the tenant', async () => {
    await planTx(async (c) => {
      await addUser(c, A);
      await addUser(c, B);
      for (const u of [A, B]) {
        await asRole(c, 'policy_owner', u);
        await c.query(
          "INSERT INTO policy.pr_approval_setting (user_id, open_pr, merge_pr) VALUES ($1, 'auto', 'ask')",
          [u],
        );
        await c.query(
          `INSERT INTO policy.pr_block_notice (id, user_id, agent_id, role, reason)
           VALUES ($1, $2, $3, 'open_pr', 'gate_failed')`,
          [randomUlid(), u, AGENT],
        );
      }
      await deleteUser(c, A);
      const scope = await c.query<{ s: string }>(
        "SELECT current_setting('app.user_id', true) AS s",
      );
      expect(scope.rows[0]?.s).toBe(A);
      for (const t of ['pr_approval_setting', 'pr_block_notice']) {
        expect(await count(c, A, 'policy', t)).toBe(0);
        expect(await count(c, B, 'policy', t)).toBe(1);
      }
    });
  });
});
