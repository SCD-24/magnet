import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import {
  ASSIGNER,
  OWNER,
  PEER,
  REF_A,
  USER,
  adminRows,
  callWork,
  createItem,
  expectWorkRefused,
  ownerRows,
  registerAll,
  setItem,
  taskOf,
} from './__fixtures__/work-item-fn.js';

const ITEM = 'SELECT * FROM runtime.work_item WHERE id = $1';
const FACTS = 'SELECT * FROM runtime.work_item_fact WHERE item_id = $1 ORDER BY at, id';

describe.skipIf(!dbUrl)('work-item review fixes (0262, 0263, integration)', () => {
  describe('done is confirmed by the assigner it was proposed to', () => {
    it('does not let an owner confirm its own item by handing it off first', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const { id, task } = await createItem(c);
        // ASSIGNER assigns the item to OWNER; OWNER hands it to PEER, then tries to set done.
        await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
        const handed = await callWork(c, 'handoff', task, { item: id, agent: PEER });
        // The assigner who gave the work stays the one who confirms it.
        expect(handed.item).toMatchObject({ owner_agent_id: PEER, assigner_agent_id: ASSIGNER });
        for (const state of ['open', 'in_progress', 'waiting', 'blocked']) {
          await setItem(c, id, `state = '${state}', waiting_on_agent_id = NULL`);
          const done = { fn: 'state' as const, taskId: task, args: { item: id, to: 'done' } };
          await expectWorkRefused(c, done, 'work_item_not_allowed');
        }
      });
    });

    it('does not let the old owner confirm when it became the assigner of an unassigned item', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const { id, task } = await createItem(c);
        await callWork(c, 'handoff', task, { item: id, agent: PEER });
        // OWNER is now the assigner; done from open (or any state but waiting on it) is refused.
        const done = { fn: 'state' as const, taskId: task, args: { item: id, to: 'done' } };
        await expectWorkRefused(c, done, 'work_item_not_allowed');
        await callWork(c, 'state', await taskOf(c, PEER), {
          item: id,
          to: 'waiting',
          waiting_on: OWNER,
        });
        const res = await callWork(c, 'state', task, { item: id, to: 'done' });
        expect(res.item).toMatchObject({ state: 'done', done_by_agent_id: OWNER });
      });
    });

    it('lets the assigner take done only from waiting on itself', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const { id } = await createItem(c);
        await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
        const assigner = await taskOf(c, ASSIGNER);
        const done = { fn: 'state' as const, taskId: assigner, args: { item: id, to: 'done' } };
        await expectWorkRefused(c, done, 'work_item_not_allowed');
        await setItem(c, id, `state = 'waiting', waiting_on_agent_id = '${PEER}'`);
        await expectWorkRefused(c, done, 'work_item_not_allowed');
        await setItem(c, id, `waiting_on_agent_id = '${ASSIGNER}'`);
        expect((await callWork(c, 'state', assigner, { item: id, to: 'done' })).item.state).toBe(
          'done',
        );
      });
    });
  });

  describe('taint reaches the item from every function', () => {
    it('marks the item tainted when a tainted caller moves, hands off or updates it', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        for (const [fn, args] of [
          ['state', { to: 'in_progress' }],
          ['handoff', { agent: PEER }],
          ['update', { ref: REF_A }],
        ] as const) {
          const { id, task } = await createItem(c);
          await callWork(c, fn, task, { item: id, ...args }, { tainted: true });
          const [row] = await ownerRows(c, ITEM, [id]);
          expect(row?.['tainted'], fn).toBe(true);
        }
        const { id, task } = await createItem(c);
        await callWork(c, 'state', task, { item: id, to: 'in_progress' });
        expect((await ownerRows(c, ITEM, [id]))[0]?.['tainted']).toBe(false);
        const made = await taskOf(c, OWNER);
        const tainted = await callWork(c, 'create', made, { title: 'T' }, { tainted: true });
        expect(tainted.item.tainted).toBe(true);
      });
    });

    it('taints the fact and the item on a repeated fact from a tainted caller', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const { id, task } = await createItem(c);
        const first = await callWork(c, 'fact', task, { item: id, claim: 'seen' });
        expect(first.item.tainted).toBe(false);
        const again = await callWork(
          c,
          'fact',
          task,
          { item: id, claim: 'seen' },
          { tainted: true },
        );
        expect(again.fact).toEqual({ id: first.fact.id, created: false });
        expect(again.item.tainted).toBe(true);
        const [fact] = await ownerRows(c, FACTS, [id]);
        expect(fact?.['tainted']).toBe(true);
        expect((await ownerRows(c, ITEM, [id]))[0]?.['tainted']).toBe(true);
      });
    });

    it('keeps a self fact and a relayed fact of the same text apart', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const { id, task } = await createItem(c);
        const self = await callWork(c, 'fact', task, { item: id, claim: 'same' });
        const relayed = await callWork(c, 'fact', task, {
          item: id,
          claim: 'same',
          source: 'relayed',
          relayed_from: PEER,
        });
        expect(relayed.fact.created).toBe(true);
        expect(relayed.fact.id).not.toBe(self.fact.id);
        const other = await callWork(c, 'fact', task, {
          item: id,
          claim: 'same',
          source: 'relayed',
          relayed_from: ASSIGNER,
        });
        expect(other.fact.created).toBe(true);
        const repeat = await callWork(c, 'fact', task, {
          item: id,
          claim: 'same',
          source: 'relayed',
          relayed_from: PEER,
        });
        expect(repeat.fact).toEqual({ id: relayed.fact.id, created: false });
        expect(await ownerRows(c, FACTS, [id])).toHaveLength(3);
      });
    });
  });

  describe('purge_agent_work_items bumps the revision', () => {
    it('bumps rev and updated_at on both updates, and a waiting item that lost its agent opens', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const stale = new Date(Date.now() - 86_400_000).toISOString();
        const make = async (set: string): Promise<string> => {
          const { id } = await createItem(c);
          await setItem(c, id, `${set}, updated_at = '${stale}'`);
          return id;
        };
        const assigned = await make(`assigner_agent_id = '${PEER}'`);
        const waiting = await make(`state = 'waiting', waiting_on_agent_id = '${PEER}'`);
        const blocked = await make(`state = 'blocked', waiting_on_agent_id = '${PEER}'`);
        const untouched = await make(`assigner_agent_id = '${ASSIGNER}'`);
        await asRole(c, 'runtime_service', USER);
        await c.query('SELECT runtime.purge_agent_work_items($1)', [PEER]);
        const get = async (id: string): Promise<Record<string, unknown>> =>
          (await ownerRows(c, ITEM, [id]))[0] ?? {};
        expect(await get(assigned)).toMatchObject({ assigner_agent_id: null, rev: 2 });
        expect(await get(waiting)).toMatchObject({
          waiting_on_agent_id: null,
          state: 'open',
          rev: 2,
        });
        expect(await get(blocked)).toMatchObject({
          waiting_on_agent_id: null,
          state: 'blocked',
          rev: 2,
        });
        expect(await get(untouched)).toMatchObject({ assigner_agent_id: ASSIGNER, rev: 1 });
        const fresh = await ownerRows(
          c,
          "SELECT id FROM runtime.work_item WHERE updated_at > now() - interval '1 hour'",
        );
        expect(fresh.map((r) => r['id']).sort()).toEqual([assigned, waiting, blocked].sort());
      });
    });
  });

  describe('registry_owner and the transition event', () => {
    it('refuses work_item.transitioned to registry_owner and still lets it append account events', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const insert =
          "INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload) VALUES ($1, $2, $3, now(), 'agent-registry', 'system', '{}')";
        await c.query('RESET ROLE');
        await c.query("SELECT set_config('app.user_id', $1, true)", [USER]);
        await c.query('SET LOCAL ROLE registry_owner');
        await c.query('SAVEPOINT ok');
        await c.query(insert, [randomUlid(), USER, 'account.approved']);
        await c.query('ROLLBACK TO ok');
        await c.query('SAVEPOINT no');
        await expect(
          c.query(insert, [randomUlid(), USER, 'work_item.transitioned']),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO no');
        // The migrator, which inherits registry_owner, is not bound by the new policy.
        await c.query('RESET ROLE');
        await c.query(insert, [randomUlid(), USER, 'work_item.transitioned']);
        expect(
          await adminRows(c, "SELECT 1 FROM event_log.event WHERE type = 'work_item.transitioned'"),
        ).toHaveLength(1);
      });
    });
  });
});
