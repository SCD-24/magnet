import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { dbUrl } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import {
  OTHER_USER,
  OWNER,
  PEER,
  USER,
  WORK_ROLE,
  adminRows,
  registerAll,
} from './__fixtures__/work-item-fn.js';

const BY_HANDLE = 'SELECT registry.work_item_agent_by_handle($1) AS id';
const HANDLES = 'SELECT agent_id, handle FROM registry.work_item_agent_handles($1::text[])';

/** A handle row of `agent` under `user`, written as the migrator under that tenant. */
async function addHandle(
  c: pg.Client,
  agent: string,
  handle: string,
  state = 'active',
  user = USER,
): Promise<void> {
  await adminRows(
    c,
    `INSERT INTO registry.handle (handle, agent_id, owner_id, state, expires_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'reserved' THEN now() + interval '1 day' END)`,
    [handle, agent, user, state],
    user,
  );
}

/** Rows of a statement run as the worker role under `user` (`null` leaves app.user_id unset). */
async function asWorker<T extends pg.QueryResultRow>(
  c: pg.Client,
  user: string | null,
  sql: string,
  params: unknown[],
): Promise<T[]> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user ?? '']);
  await c.query(`SET LOCAL ROLE ${WORK_ROLE}`);
  return (await c.query<T>(sql, params)).rows;
}

describe.skipIf(!dbUrl)('work_item tool migration 0264 (integration)', () => {
  it('finds the live agent of the caller by its handle, whatever the case, and nothing else', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await addHandle(c, OWNER, '@dev-one');
      await addHandle(c, PEER, '@old-name', 'reserved');
      const id = async (h: string, user: string | null = USER): Promise<string | null> =>
        (await asWorker<{ id: string | null }>(c, user, BY_HANDLE, [h]))[0]?.id ?? null;
      expect(await id('@dev-one')).toBe(OWNER);
      expect(await id('@Dev-One')).toBe(OWNER);
      // No @, a reserved (renamed-away) handle, an unknown handle and a malformed one find nothing.
      expect(await id('dev-one')).toBeNull();
      expect(await id('@old-name')).toBeNull();
      expect(await id('@nobody')).toBeNull();
      expect(await id("@dev-one' OR 1=1")).toBeNull();
      // Another tenant, and an unset tenant, find nothing.
      expect(await id('@dev-one', OTHER_USER)).toBeNull();
      expect(await id('@dev-one', null)).toBeNull();
    });
  });

  it('does not find an archived agent', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await addHandle(c, OWNER, '@dev-one');
      await adminRows(c, 'UPDATE registry.agent SET archived_at = now() WHERE id = $1', [OWNER]);
      const rows = await asWorker<{ id: string | null }>(c, USER, BY_HANDLE, ['@dev-one']);
      expect(rows[0]?.id).toBeNull();
    });
  });

  it('names agents by their active handle for the caller only, at most 100 ids', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await addHandle(c, OWNER, '@dev-one');
      await addHandle(c, PEER, '@old-name', 'reserved');
      const ids = [OWNER, PEER, 'not-an-id'];
      const own = await asWorker<{ agent_id: string; handle: string }>(c, USER, HANDLES, [ids]);
      expect(own).toEqual([{ agent_id: OWNER, handle: '@dev-one' }]);
      expect(await asWorker(c, OTHER_USER, HANDLES, [ids])).toEqual([]);
      expect(await asWorker(c, null, HANDLES, [ids])).toEqual([]);
      const many = [...Array.from({ length: 100 }, (_, i) => `x${String(i)}`), OWNER];
      expect(await asWorker(c, USER, HANDLES, [many])).toEqual([]);
    });
  });

  it('lets the worker role run the two lookups and nothing else in registry', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await addHandle(c, OWNER, '@dev-one');
      await c.query('SAVEPOINT denied');
      await asWorker(c, USER, 'SELECT 1', []);
      await expect(c.query('SELECT handle FROM registry.handle')).rejects.toMatchObject({
        code: '42501',
      });
      await c.query('ROLLBACK TO denied');
      const fn = await adminRows<{ owner: string; acl: string | null }>(
        c,
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl FROM pg_proc p
         WHERE p.pronamespace = 'registry'::regnamespace AND p.proname = 'work_item_agent_by_handle'`,
      );
      expect(fn[0]?.owner).toBe('registry_owner');
      expect(fn[0]?.acl).not.toMatch(/(^|[{,])=X/);
    });
  });

  it('lets a user grant the work_item tool to an agent, as a first-party grant', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await adminRows(c, 'SELECT 1');
      const rows = await adminRows<{ tool_id: string }>(
        c,
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
         VALUES ($1, 'work_item', 'allow', $2, ARRAY['create','show']) RETURNING tool_id`,
        [OWNER, USER],
      );
      expect(rows[0]?.tool_id).toBe('work_item');
    });
  });
});
