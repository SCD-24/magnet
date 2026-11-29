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
  callWork,
  createItem,
  expectWorkRefused,
  grantAccess,
  adminRows,
  ownerRows,
  registerAll,
  setItem,
  taskOf,
} from './__fixtures__/work-item-fn.js';

const NOT_FOUND = 'work_item_not_found';

describe.skipIf(!dbUrl)('work-item functions: show and list (0261, integration)', () => {
  it('shows an item to its owner, its assigner and an agent with an access row, and to nobody else', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      await grantAccess(c, id, PEER);
      for (const agent of [OWNER, ASSIGNER, PEER]) {
        const res = await callWork(c, 'show', await taskOf(c, agent), { item: id });
        expect(res.item.id, agent).toBe(id);
      }
      const outsider = await taskOf(c, OUTSIDER);
      await expectWorkRefused(c, { fn: 'show', taskId: outsider, args: { item: id } }, NOT_FOUND);
      // The same error as an item that does not exist.
      const missing = { fn: 'show' as const, taskId: outsider, args: { item: randomUlid() } };
      await expectWorkRefused(c, missing, NOT_FOUND);
    });
  });

  it('does not show an item of another user to an agent of the same id in another tenant', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const theirs = await taskOf(c, OWNER, { user: OTHER_USER });
      const call = { fn: 'show' as const, taskId: theirs, args: { item: id } };
      await expectWorkRefused(c, call, NOT_FOUND, { user: OTHER_USER });
    });
  });

  it('refuses a show with a bad or extra argument', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      for (const args of [{}, { item: 'nope' }, { item: id, more: 1 }, { item: 5 }]) {
        await expectWorkRefused(c, { fn: 'show', taskId: task, args }, 'work_item_invalid');
      }
    });
  });

  it('computes stale at read time: only on an item with a ref, from the fact’s own ref', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const pinned = await createItem(c, OWNER, { title: 'Pinned', ref: REF_A });
      const plain = await createItem(c, OWNER, { title: 'Plain' });
      for (const [id, task] of [
        [pinned.id, pinned.task],
        [plain.id, plain.task],
      ] as const) {
        await callWork(c, 'fact', task, { item: id, claim: 'at A', ref: REF_A });
        await callWork(c, 'fact', task, { item: id, claim: 'at B', ref: REF_B });
        await callWork(c, 'fact', task, { item: id, claim: 'no ref' });
      }
      const stale = async (id: string): Promise<Record<string, boolean>> => {
        const { item } = await callWork(c, 'show', await taskOf(c, OWNER), { item: id });
        return Object.fromEntries(
          item.facts.map((f: { claim: string; stale: boolean }) => [f.claim, f.stale]),
        );
      };
      expect(await stale(pinned.id)).toEqual({ 'at A': false, 'at B': true, 'no ref': true });
      expect(await stale(plain.id)).toEqual({ 'at A': false, 'at B': false, 'no ref': false });
      // Nothing is stored: re-pinning the item flips the answer with no write to the facts.
      await setItem(c, pinned.id, `ref_kind = 'git_commit', ref_value = '${REF_B.value}'`);
      expect(await stale(pinned.id)).toEqual({ 'at A': true, 'at B': false, 'no ref': true });
      const cols = await adminRows(
        c,
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_schema = 'runtime' AND table_name = 'work_item_fact' AND column_name ~ 'stale'`,
      );
      expect(cols[0]?.['n']).toBe(0);
    });
  });

  it('shows facts with their source, relayed_from and per-fact taint, and the item taint', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'fact', task, { item: id, claim: 'seen' });
      const tainted = await taskOf(c, OWNER);
      await callWork(
        c,
        'fact',
        tainted,
        { item: id, claim: 'heard', source: 'relayed', relayed_from: PEER },
        { tainted: true },
      );
      const { item } = await callWork(c, 'show', task, { item: id });
      expect(item.tainted).toBe(true);
      expect(item.fact_count).toBe(2);
      expect(item.facts).toMatchObject([
        { claim: 'seen', source: 'self', relayed_from_agent_id: null, tainted: false },
        { claim: 'heard', source: 'relayed', relayed_from_agent_id: PEER, tainted: true },
      ]);
    });
  });

  it('lists the items the caller owns, assigns or waits on, as id, state and rev, and no others', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const mine = await createItem(c, OWNER, { title: 'mine' });
      const assigned = await createItem(c, PEER, { title: 'assigned by me' });
      await setItem(c, assigned.id, `assigner_agent_id = '${OWNER}'`);
      const waited = await createItem(c, PEER, { title: 'waits on me' });
      await setItem(c, waited.id, `state = 'waiting', waiting_on_agent_id = '${OWNER}'`);
      const handed = await createItem(c, PEER, { title: 'handed to me, no column' });
      await grantAccess(c, handed.id, OWNER);
      await createItem(c, PEER, { title: 'not mine' });
      const other = await createItem(c, OUTSIDER, { title: 'other' });
      expect(other.id).not.toBe(mine.id);
      const res = await callWork(c, 'list', await taskOf(c, OWNER), {});
      expect(res.truncated).toBe(false);
      const ids = res.items.map((i: { id: string }) => i.id).sort();
      expect(ids).toEqual([mine.id, assigned.id, waited.id].sort());
      expect(res.items.find((i: { id: string }) => i.id === waited.id)).toEqual({
        id: waited.id,
        state: 'waiting',
        rev: 1,
      });
      expect(Object.keys(res.items[0]).sort()).toEqual(['id', 'rev', 'state']);
    });
  });

  it('lists at most 25, the items not done first, and says when it cut', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item (id, user_id, title, owner_agent_id, state, done_at, updated_at)
         SELECT runtime.plan_new_id(), $1, 't' || g, $2, CASE WHEN g <= 10 THEN 'done' ELSE 'open' END,
           CASE WHEN g <= 10 THEN now() END, now() + g * interval '1 second'
         FROM generate_series(1, 40) g`,
        [USER, OWNER],
      );
      const res = await callWork(c, 'list', await taskOf(c, OWNER), {});
      expect(res.items).toHaveLength(25);
      expect(res.truncated).toBe(true);
      expect(res.items.every((i: { state: string }) => i.state === 'open')).toBe(true);
      await expectWorkRefused(
        c,
        { fn: 'list', taskId: await taskOf(c, OWNER), args: { x: 1 } },
        'work_item_invalid',
      );
      // Items of another tenant never list, even for the same agent id.
      const none = await callWork(
        c,
        'list',
        await taskOf(c, OWNER, { user: OTHER_USER }),
        {},
        {
          user: OTHER_USER,
        },
      );
      expect(none.items).toEqual([]);
      expect(await ownerRows(c, 'SELECT count(*)::int AS n FROM runtime.work_item')).toEqual([
        { n: 40 },
      ]);
    });
  });
});
