import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  randomUlid,
} from './__fixtures__/db.js';
import { migrate } from './migrate.js';

const LOGIN = 'magnet_policy_guard';
const PG_CHECK_VIOLATION = '23514';
const U = fixture('C');
const OTHER = fixture('J');
const TAINT_SQL = 'SELECT policy.taint_task($1, $2)';
const FLOOR_SQL = 'SELECT inherited_taint FROM policy.task_principal($1)';
const SHRINK_SQL = "UPDATE runtime.task SET inherited_taint = '{}' WHERE id = $1";
const TAINT_FN = 'policy.taint_task(public.ulid, text[])';

/** Connection URL of the Guard's login on DATABASE_URL's database. */
function loginUrl(): string {
  const password = process.env['POLICY_GUARD_DB_PASSWORD'];
  if (!password)
    throw new Error(`POLICY_GUARD_DB_PASSWORD must be set: this suite logs in as ${LOGIN}`);
  const url = new URL(dbUrl);
  url.username = LOGIN;
  url.password = password;
  return url.toString();
}

/** Inserts (and commits) a task of `U` whose floor is `taint`, as runtime_owner. */
async function seedTask(admin: pg.Client, id: string, taint: string[]): Promise<void> {
  await admin.query('BEGIN');
  await asTenant(admin, U);
  await admin.query('SET LOCAL ROLE runtime_owner');
  await admin.query(
    `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, inherited_taint)
     VALUES ($1, $2, $2, 'normal', 0, $3)`,
    [id, U, taint],
  );
  await admin.query('COMMIT');
}

async function deleteTask(admin: pg.Client, id: string): Promise<void> {
  await admin.query('BEGIN');
  await asTenant(admin, U);
  await admin.query('SET LOCAL ROLE runtime_owner');
  await admin.query('DELETE FROM runtime.task WHERE id = $1', [id]);
  await admin.query('COMMIT');
}

async function floorOf(c: pg.Client, id: string): Promise<string[]> {
  const res = await c.query<{ inherited_taint: string[] }>(FLOOR_SQL, [id]);
  expect(res.rows).toHaveLength(1);
  return res.rows[0]?.inherited_taint ?? [];
}

/** Runs `fn` in a transaction on `c` that is always rolled back. */
async function rolledBack(c: pg.Client, fn: () => Promise<void>): Promise<void> {
  await c.query('BEGIN');
  try {
    await fn();
  } finally {
    await c.query('ROLLBACK');
  }
}

describe.skipIf(!dbUrl)('policy.taint_task and the taint floor (0109, integration)', () => {
  const clean = randomUlid();
  const tainted = randomUlid();
  let admin: pg.Client;
  let guard: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    admin = new pg.Client({ connectionString: dbUrl });
    await admin.connect();
    guard = new pg.Client({ connectionString: loginUrl() });
    await guard.connect();
    await seedTask(admin, clean, []);
    await seedTask(admin, tainted, ['web']);
  });

  afterAll(async () => {
    await deleteTask(admin, clean);
    await deleteTask(admin, tainted);
    await guard?.end();
    await admin?.end();
  });

  it('is owned by runtime_owner and executable only through policy_owner', async () => {
    const res = await admin.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
              has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS policy_owner,
              has_function_privilege($1, p.oid, 'EXECUTE') AS login,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public,
              has_function_privilege('runtime_service', p.oid, 'EXECUTE') AS runtime_service,
              has_function_privilege('registry_owner', p.oid, 'EXECUTE') AS registry_owner
         FROM pg_proc p WHERE p.oid = $2::regprocedure`,
      [LOGIN, TAINT_FN],
    );
    expect(res.rows).toEqual([
      {
        owner: 'runtime_owner',
        definer: true,
        policy_owner: true,
        login: true,
        public: false,
        runtime_service: false,
        registry_owner: false,
      },
    ]);
  });

  it('refuses a call from another role', async () => {
    await rolledBack(admin, async () => {
      await asTenant(admin, U);
      for (const role of ['runtime_service', 'registry_owner', 'platform_api_reader']) {
        await admin.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(admin, TAINT_SQL, [clean, ['web']], PG_INSUFFICIENT_PRIVILEGE);
        await admin.query('RESET ROLE');
      }
    });
  });

  it("taints only the caller's own task, as the Guard login", async () => {
    await rolledBack(guard, async () => {
      const who = await guard.query<{ s: string }>('SELECT session_user AS s');
      expect(who.rows[0]?.s).toBe(LOGIN);
      await asTenant(guard, OTHER);
      await guard.query(TAINT_SQL, [clean, ['web']]);
      expect(await floorOf(guard, clean)).toEqual([]);
      await asTenant(guard, U);
      await guard.query(TAINT_SQL, [clean, ['web', null, 'web']]);
      expect(await floorOf(guard, clean)).toEqual(['web']);
    });
  });

  it('is idempotent and keeps the order of labels already present', async () => {
    await rolledBack(guard, async () => {
      await asTenant(guard, U);
      await guard.query(TAINT_SQL, [tainted, ['web']]);
      expect(await floorOf(guard, tainted)).toEqual(['web']);
      await guard.query(TAINT_SQL, [tainted, ['mail', 'web']]);
      await guard.query(TAINT_SQL, [tainted, ['mail', 'web']]);
      expect(await floorOf(guard, tainted)).toEqual(['web', 'mail']);
    });
  });

  it('never shrinks for the Guard: no UPDATE, and an empty call keeps the floor', async () => {
    await rolledBack(guard, async () => {
      await asTenant(guard, U);
      await expectDenied(guard, SHRINK_SQL, [tainted], PG_INSUFFICIENT_PRIVILEGE);
      await guard.query(TAINT_SQL, [tainted, []]);
      expect(await floorOf(guard, tainted)).toEqual(['web']);
    });
  });

  it('never shrinks for runtime_service, which may still grow it', async () => {
    await rolledBack(admin, async () => {
      await asTenant(admin, U);
      await admin.query('SET LOCAL ROLE runtime_service');
      await expectDenied(admin, SHRINK_SQL, [tainted], PG_CHECK_VIOLATION);
      const swap = "UPDATE runtime.task SET inherited_taint = '{mail}' WHERE id = $1";
      await expectDenied(admin, swap, [tainted], PG_CHECK_VIOLATION);
      const grow = "UPDATE runtime.task SET inherited_taint = '{web,mail}' WHERE id = $1";
      const res = await admin.query(grow, [tainted]);
      expect(res.rowCount).toBe(1);
    });
  });
});
