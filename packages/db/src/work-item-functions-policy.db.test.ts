import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import {
  ASSIGNER,
  OTHER_USER,
  OUTSIDER,
  OWNER,
  PEER,
  REF_A,
  REF_B,
  USER,
  WORK_ROLE,
  adminRows,
  callWork,
  createItem,
  grantAccess,
  ownerRows,
  registerAll,
  setItem,
} from './__fixtures__/work-item-fn.js';

describe.skipIf(!dbUrl)('work-item snapshot and event policies (0262, integration)', () => {
  const snapshot = async (
    c: Parameters<typeof createItem>[0],
    item: string,
    agent: string,
  ): Promise<Record<string, unknown> | null> => {
    await c.query('RESET ROLE');
    await c.query("SELECT set_config('app.user_id', $1, true)", [USER]);
    await c.query('SET LOCAL ROLE runtime_service');
    const res = await c.query<{ s: Record<string, unknown> | null }>(
      'SELECT runtime.work_item_snapshot($1, $2) AS s',
      [item, agent],
    );
    return res.rows[0]?.s ?? null;
  };

  it('shows the prompt view to each party with its role, and NULL to a non-party or another tenant', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c, OWNER, { title: 'Pinned', ref: REF_A });
      await setItem(
        c,
        id,
        `assigner_agent_id = '${ASSIGNER}', state = 'waiting', waiting_on_agent_id = '${PEER}'`,
      );
      await callWork(c, 'fact', task, { item: id, claim: 'at A', ref: REF_A });
      await callWork(c, 'fact', task, { item: id, claim: 'at B', ref: REF_B }, { tainted: true });
      for (const [agent, role] of [
        [OWNER, 'owner'],
        [ASSIGNER, 'assigner'],
        [PEER, 'waiting_on'],
      ] as const) {
        expect(await snapshot(c, id, agent), role).toMatchObject({
          id,
          role,
          state: 'waiting',
          rev: 1,
          title: 'Pinned',
        });
      }
      const view = await snapshot(c, id, OWNER);
      expect(view).toMatchObject({ tainted: true, fact_count: 2 });
      expect(
        (view?.['facts'] as { claim: string; stale: boolean; tainted: boolean }[]).map((f) => [
          f.claim,
          f.stale,
          f.tainted,
        ]),
      ).toEqual([
        ['at A', false, false],
        ['at B', true, true],
      ]);
      await grantAccess(c, id, OUTSIDER);
      expect(await snapshot(c, id, OUTSIDER)).toMatchObject({ role: 'handed' });
      expect(await snapshot(c, id, randomUlid())).toBeNull();
      expect(await snapshot(c, randomUlid(), OWNER)).toBeNull();
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', $1, true)", [OTHER_USER]);
      await c.query('SET LOCAL ROLE runtime_service');
      const none = await c.query('SELECT runtime.work_item_snapshot($1, $2) AS s', [id, OWNER]);
      expect(none.rows[0]?.['s']).toBeNull();
    });
  });

  it('shows at most the newest 20 facts but counts all of them', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source, at)
         SELECT runtime.plan_new_id(), $1, $2, 'f' || g, $3, 'self', now() + g * interval '1 second'
         FROM generate_series(1, 30) g`,
        [id, USER, OWNER],
      );
      const view = await snapshot(c, id, OWNER);
      const facts = view?.['facts'] as { claim: string }[];
      expect(view?.['fact_count']).toBe(30);
      expect(facts).toHaveLength(20);
      expect(facts[19]?.claim).toBe('f30');
    });
  });

  it('keeps a runtime fact in view when agents wrote more than 20 facts after it (0294)', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source, at)
         SELECT runtime.plan_new_id(), $1, $2, 'r' || g, $3, 'runtime', now() + g * interval '1 second'
         FROM generate_series(1, 2) g`,
        [id, USER, OWNER],
      );
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source, at)
         SELECT runtime.plan_new_id(), $1, $2, 'a' || g, $3, 'self', now() + (10 + g) * interval '1 second'
         FROM generate_series(1, 30) g`,
        [id, USER, OWNER],
      );
      const view = await snapshot(c, id, OWNER);
      const claims = (view?.['facts'] as { claim: string }[]).map((f) => f.claim);
      expect(view?.['fact_count']).toBe(32);
      // Runtime facts first, then the newest 20 agent facts, each oldest first.
      expect(claims).toHaveLength(22);
      expect(claims.slice(0, 2)).toEqual(['r1', 'r2']);
      expect(claims[2]).toBe('a11');
      expect(claims[21]).toBe('a30');
    });
  });

  it('is executable by runtime_service only: not the worker, not PUBLIC', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', $1, true)", [USER]);
      await c.query(`SET LOCAL ROLE ${WORK_ROLE}`);
      await c.query('SAVEPOINT denied');
      await expect(
        c.query(`SELECT runtime.work_item_snapshot('${id}', '${OWNER}')`),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK TO denied');
      const res = await adminRows(
        c,
        `SELECT array_agg(pg_get_userbyid(a.grantee)::text ORDER BY 1) AS roles FROM pg_proc p, aclexplode(p.proacl) a
          WHERE p.proname = 'work_item_snapshot' AND a.privilege_type = 'EXECUTE'`,
      );
      expect(res[0]?.['roles']).toEqual(['runtime_owner', 'runtime_service']);
    });
  });

  it('holds every definer function of runtime_owner to the two event types, whatever a bug passes', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const insert =
        "INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload) VALUES ($1, $2, $3, now(), $4, $5, '{}')";
      const ok: [string, string, string][] = [
        ['work_item.transitioned', 'agent-runtime', 'system'],
        ['room.deleted', 'platform-api', 'system'],
      ];
      const refused: [string, string, string][] = [
        ['work_item.transitioned', 'agent-runtime', 'user'],
        ['work_item.transitioned', 'agent-runtime', 'untrusted'],
        ['work_item.transitioned', 'web-app', 'system'],
        ['message.received', 'web-app', 'user'],
        ['approval.decided', 'platform-api', 'user'],
        ['agent.message', 'agent-runtime', 'system'],
      ];
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', $1, true)", [USER]);
      await c.query('SET LOCAL ROLE runtime_owner');
      for (const [type, source, trust] of ok) {
        await c.query('SAVEPOINT ins');
        await c.query(insert, [randomUlid(), USER, type, source, trust]);
        await c.query('ROLLBACK TO ins');
      }
      for (const [type, source, trust] of refused) {
        await c.query('SAVEPOINT ins');
        await expect(
          c.query(insert, [randomUlid(), USER, type, source, trust]),
          type + trust,
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO ins');
      }
    });
  });

  it('lets runtime_service read the type across tenants and keeps it from scheduler_service', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'state', task, { item: id, to: 'in_progress' });
      const read = async (role: string): Promise<number> => {
        await c.query('RESET ROLE');
        await c.query("SELECT set_config('app.user_id', '', true)");
        await c.query(`SET LOCAL ROLE ${role}`);
        const res = await c.query(
          "SELECT 1 FROM event_log.event WHERE type = 'work_item.transitioned'",
        );
        return res.rowCount ?? 0;
      };
      expect(await read('runtime_service')).toBe(1);
      expect(await read('scheduler_service')).toBe(0);
    });
  });
});
