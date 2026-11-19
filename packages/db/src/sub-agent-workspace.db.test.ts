import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const WORKSPACE_FILE = '0190_sub_agent_workspace.sql';
const PG_CHECK_VIOLATION = '23514';
const U = fixture('WA');
const OTHER = fixture('WB');
const SHA = 'c'.repeat(40);
const INSERT_SQL = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name, brief,
   tools_ceiling, status, isolation, workspace_path, workspace_repo, workspace_kind,
   workspace_branch, workspace_base_sha, workspace_head_sha, workspace_state)
  VALUES ($1, $2, $2, $3, $3, $4, 1, 'n', 'b', '[]', 'running', $5, $6, $7, $8, $9, $10, $11, $12)`;

/** The workspace fields of one sub-agent row. */
interface Workspace {
  isolation: string;
  path: string | null;
  repo: string | null;
  kind: string | null;
  branch: string | null;
  baseSha: string | null;
  headSha: string | null;
  state: string | null;
}

const ISOLATED: Workspace = {
  isolation: 'workspace',
  path: '~/.sub-agents/x',
  repo: '~/src/app',
  kind: 'worktree',
  branch: 'sub/x',
  baseSha: SHA,
  headSha: 'd'.repeat(64),
  state: 'ready',
};

/** Insert parameters for a row of tenant U with workspace `w`; returns them and the child task. */
function rowParams(w: Workspace): { params: unknown[]; child: string } {
  const child = randomUlid();
  const params = [randomUlid(), U, randomUlid(), child, w.isolation, w.path, w.repo, w.kind];
  return { params: [...params, w.branch, w.baseSha, w.headSha, w.state], child };
}

/** Runs `fn` as runtime_service for tenant U, the migration lock taken first. */
function serviceTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await asTenant(c, U);
    await c.query('SET LOCAL ROLE runtime_service');
    await fn(c);
  });
}

describe.skipIf(!dbUrl)('runtime.sub_agent workspace columns (0190, integration)', () => {
  it('accepts a good row and refuses each bad workspace value', async () => {
    await serviceTx(async (c) => {
      await c.query(INSERT_SQL, rowParams(ISOLATED).params);
      await c.query(INSERT_SQL, rowParams({ ...ISOLATED, kind: 'folder', repo: null }).params);
      const bad: Partial<Workspace>[] = [
        { repo: 'src/app' },
        { kind: 'x' },
        { baseSha: 'a'.repeat(39) },
        { headSha: 'a'.repeat(39) },
        { state: 'done' },
        { isolation: 'none' },
      ];
      for (const change of bad) {
        const { params } = rowParams({ ...ISOLATED, ...change });
        await expectDenied(c, INSERT_SQL, params, PG_CHECK_VIOLATION);
      }
    });
  });

  it('isolates workspace rows by tenant', async () => {
    await serviceTx(async (c) => {
      const { params } = rowParams(ISOLATED);
      await c.query(INSERT_SQL, params);
      const sql = 'SELECT workspace_state FROM runtime.sub_agent WHERE id = $1';
      expect((await c.query(sql, [params[0]])).rows).toEqual([{ workspace_state: 'ready' }]);
      await asTenant(c, OTHER);
      expect((await c.query(sql, [params[0]])).rows).toEqual([]);
    });
  });

  it('task_sub_agent returns the isolation and the working folder', async () => {
    await serviceTx(async (c) => {
      const isolated = rowParams(ISOLATED);
      const plain = rowParams({
        ...ISOLATED,
        isolation: 'none',
        path: null,
        repo: null,
        kind: null,
        branch: null,
        baseSha: null,
        headSha: null,
        state: null,
      });
      await c.query(INSERT_SQL, isolated.params);
      await c.query(INSERT_SQL, plain.params);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      const sql = 'SELECT isolation, workspace_path FROM policy.task_sub_agent($1)';
      expect((await c.query(sql, [isolated.child])).rows).toEqual([
        { isolation: 'workspace', workspace_path: '~/.sub-agents/x' },
      ]);
      expect((await c.query(sql, [plain.child])).rows).toEqual([
        { isolation: 'none', workspace_path: null },
      ]);
    });
  });

  it('task_sub_agent executes for policy_owner and not for PUBLIC', async () => {
    await inTx(async (c) => {
      const res = await c.query(
        `SELECT has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS policy_owner,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public,
                pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'policy' AND p.proname = 'task_sub_agent'`,
      );
      expect(res.rows).toEqual([
        { policy_owner: true, public: false, owner: 'runtime_owner', definer: true },
      ]);
    });
  });

  it('re-applies cleanly twice on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, WORKSPACE_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
