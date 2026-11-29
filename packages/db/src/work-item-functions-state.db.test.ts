import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import {
  ASSIGNER,
  OTHER_USER,
  OUTSIDER,
  OWNER,
  PEER,
  adminRows,
  callWork,
  createItem,
  expectWorkRefused,
  grantAccess,
  ownerRows,
  registerAll,
  setItem,
  taskOf,
} from './__fixtures__/work-item-fn.js';

type State = 'open' | 'in_progress' | 'waiting' | 'blocked' | 'done';
const STATES: State[] = ['open', 'in_progress', 'waiting', 'blocked', 'done'];
/** The edges of ADR 0003 and the spec: every other pair is refused. */
const EDGES: Record<State, State[]> = {
  open: ['in_progress', 'waiting', 'blocked', 'done'],
  in_progress: ['waiting', 'blocked', 'done', 'open'],
  waiting: ['in_progress', 'blocked', 'done', 'open'],
  blocked: ['in_progress', 'waiting', 'open', 'done'],
  done: ['open'],
};
const EVENTS =
  "SELECT payload, source, trust, user_id FROM event_log.event WHERE type = 'work_item.transitioned' ORDER BY id";

/** An item of OWNER with no assigner, put in `state` as the table owner (done needs done_at). */
async function itemIn(
  c: Parameters<typeof createItem>[0],
  state: State,
  wait = false,
): Promise<{ id: string }> {
  const { id } = await createItem(c);
  const done = state === 'done' ? ", done_at = now(), done_by_agent_id = '" + OWNER + "'" : '';
  const waiting =
    wait && (state === 'waiting' || state === 'blocked') ? `, waiting_on_agent_id = '${PEER}'` : '';
  await setItem(c, id, `state = '${state}'${done}${waiting}`);
  return { id };
}

describe.skipIf(!dbUrl)('work-item functions: state (0262, integration)', () => {
  it('takes exactly the edges of the graph for the owner of an item with no assigner', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      for (const from of STATES) {
        for (const to of STATES) {
          if (from === to) continue;
          await c.query('SAVEPOINT edge');
          const { id } = await itemIn(c, from);
          const call = {
            fn: 'state' as const,
            taskId: await taskOf(c, OWNER),
            args: { item: id, to },
          };
          if (EDGES[from].includes(to)) {
            const res = await callWork(c, 'state', call.taskId, call.args);
            expect(res.item, `${from} -> ${to}`).toMatchObject({ state: to, rev: 2 });
          } else {
            await expectWorkRefused(c, call, 'work_item_bad_transition');
          }
          await c.query('ROLLBACK TO edge');
        }
        await c.query('SAVEPOINT same');
        const { id } = await itemIn(c, from);
        const same = {
          fn: 'state' as const,
          taskId: await taskOf(c, OWNER),
          args: { item: id, to: from },
        };
        await expectWorkRefused(c, same, 'work_item_bad_transition');
        await c.query('ROLLBACK TO same');
      }
    });
  });

  it('refuses a bad state, an unknown argument, a bad waiting_on and a waiting_on for another state', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const bad: Record<string, unknown>[] = [
        { to: 'closed' },
        { to: 5 },
        {},
        { to: 'waiting', waiting_on: 'nope' },
        { to: 'in_progress', waiting_on: PEER },
        { to: 'waiting', waiting_on: OWNER },
        { to: 'waiting', extra: 1 },
        { to: 'waiting', expect_rev: 0 },
        { to: 'waiting', expect_rev: '1' },
        { to: 'waiting', expect_rev: 1.5 },
      ];
      for (const extra of bad) {
        const call = { fn: 'state' as const, taskId: task, args: { item: id, ...extra } };
        await expectWorkRefused(c, call, 'work_item_invalid');
      }
      const unknown = { item: id, to: 'waiting', waiting_on: randomUlid() };
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: task, args: unknown },
        'work_item_agent_unknown',
      );
    });
  });

  it('lets the owner finish an item with no assigner, and records done_at and done_by', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const done = (await callWork(c, 'state', task, { item: id, to: 'done' })).item;
      expect(done).toMatchObject({ state: 'done', done_by_agent_id: OWNER });
      expect(done.done_at).not.toBeNull();
      const reopened = (await callWork(c, 'state', task, { item: id, to: 'open' })).item;
      expect(reopened).toMatchObject({
        state: 'open',
        done_at: null,
        done_by_agent_id: null,
        rev: 3,
      });
    });
  });

  it('refuses the owner done when a distinct assigner exists, and lets the assigner confirm', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await setItem(
        c,
        id,
        `assigner_agent_id = '${ASSIGNER}', state = 'waiting', waiting_on_agent_id = '${ASSIGNER}'`,
      );
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: task, args: { item: id, to: 'done' } },
        'work_item_not_allowed',
      );
      const res = await callWork(c, 'state', await taskOf(c, ASSIGNER), { item: id, to: 'done' });
      expect(res.item).toMatchObject({ state: 'done', done_by_agent_id: ASSIGNER });
      // Only the owner or the assigner reopens a done item; a party with an access row may not.
      await grantAccess(c, id, PEER);
      const peerOpens = {
        fn: 'state' as const,
        taskId: await taskOf(c, PEER),
        args: { item: id, to: 'open' },
      };
      await expectWorkRefused(c, peerOpens, 'work_item_not_allowed');
      const reopened = await callWork(c, 'state', await taskOf(c, ASSIGNER), {
        item: id,
        to: 'open',
      });
      expect(reopened.item.state).toBe('open');
    });
  });

  it('limits the assigner to done, open and blocked, and refuses an outsider as not found', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      const assigner = await taskOf(c, ASSIGNER);
      for (const to of ['in_progress', 'waiting'] as const) {
        const call = { fn: 'state' as const, taskId: assigner, args: { item: id, to } };
        await expectWorkRefused(c, call, 'work_item_not_allowed');
      }
      expect((await callWork(c, 'state', assigner, { item: id, to: 'blocked' })).item.state).toBe(
        'blocked',
      );
      expect((await callWork(c, 'state', assigner, { item: id, to: 'open' })).item.state).toBe(
        'open',
      );
      const outsider = {
        fn: 'state' as const,
        taskId: await taskOf(c, OUTSIDER),
        args: { item: id, to: 'open' },
      };
      await expectWorkRefused(c, outsider, 'work_item_not_found');
      const foreign = await taskOf(c, OWNER, { user: OTHER_USER });
      const wrongUser = { fn: 'state' as const, taskId: foreign, args: { item: id, to: 'open' } };
      await expectWorkRefused(c, wrongUser, 'work_item_not_found', { user: OTHER_USER });
    });
  });

  it('lets another party only add facts, plus move a waiting item that waits on it to in_progress', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await grantAccess(c, id, PEER);
      const peer = await taskOf(c, PEER);
      for (const to of ['open', 'in_progress', 'waiting', 'blocked', 'done'] as const) {
        await c.query('SAVEPOINT p');
        const call = { fn: 'state' as const, taskId: peer, args: { item: id, to } };
        await expectWorkRefused(
          c,
          call,
          to === 'open' ? 'work_item_bad_transition' : 'work_item_not_allowed',
        );
        await c.query('ROLLBACK TO p');
      }
      await setItem(c, id, `state = 'waiting', waiting_on_agent_id = '${PEER}'`);
      for (const to of ['open', 'blocked', 'done'] as const) {
        const call = { fn: 'state' as const, taskId: peer, args: { item: id, to } };
        await expectWorkRefused(c, call, 'work_item_not_allowed');
      }
      const moved = await callWork(c, 'state', peer, { item: id, to: 'in_progress' });
      expect(moved.item).toMatchObject({ state: 'in_progress', waiting_on_agent_id: null, rev: 2 });
      // Another waiting item waits on someone else: the peer may not move it.
      const other = await itemIn(c, 'waiting');
      await setItem(c, other.id, `waiting_on_agent_id = '${ASSIGNER}'`);
      await grantAccess(c, other.id, PEER);
      const call = {
        fn: 'state' as const,
        taskId: peer,
        args: { item: other.id, to: 'in_progress' },
      };
      await expectWorkRefused(c, call, 'work_item_not_allowed');
    });
  });

  it('keeps waiting_on only for waiting and blocked, grants it an access row and clears it on leaving', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const waiting = await callWork(c, 'state', task, {
        item: id,
        to: 'waiting',
        waiting_on: PEER,
      });
      expect(waiting.item).toMatchObject({ state: 'waiting', waiting_on_agent_id: PEER });
      const rows = await ownerRows(
        c,
        'SELECT agent_id, via, granted_by_agent_id FROM runtime.work_item_access',
      );
      expect(rows).toEqual([{ agent_id: PEER, via: 'waiting_on', granted_by_agent_id: OWNER }]);
      // waiting -> blocked without a name keeps who it waits on; blocked -> in_progress clears it.
      const blocked = await callWork(c, 'state', task, { item: id, to: 'blocked' });
      expect(blocked.item.waiting_on_agent_id).toBe(PEER);
      const back = await callWork(c, 'state', task, { item: id, to: 'in_progress' });
      expect(back.item.waiting_on_agent_id).toBeNull();
      // open -> waiting with no name waits on nobody; the peer keeps the access row it got.
      const none = await callWork(c, 'state', task, { item: id, to: 'waiting' });
      expect(none.item.waiting_on_agent_id).toBeNull();
      expect(await ownerRows(c, 'SELECT 1 FROM runtime.work_item_access')).toHaveLength(1);
      // The assigner as waiting_on adds no row: it is a column of the item.
      await setItem(
        c,
        id,
        `assigner_agent_id = '${ASSIGNER}', state = 'open', waiting_on_agent_id = NULL`,
      );
      await callWork(c, 'state', task, { item: id, to: 'waiting', waiting_on: ASSIGNER });
      expect(await ownerRows(c, 'SELECT 1 FROM runtime.work_item_access')).toHaveLength(1);
    });
  });

  it('compares expect_rev and refuses a stale one before anything else changes', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'state', task, { item: id, to: 'in_progress', expect_rev: 1 });
      const stale = {
        fn: 'state' as const,
        taskId: task,
        args: { item: id, to: 'blocked', expect_rev: 1 },
      };
      await expectWorkRefused(c, stale, 'work_item_rev_mismatch');
      const ahead = {
        fn: 'state' as const,
        taskId: task,
        args: { item: id, to: 'blocked', expect_rev: 9 },
      };
      await expectWorkRefused(c, ahead, 'work_item_rev_mismatch');
      const [row] = await ownerRows(c, 'SELECT state, rev FROM runtime.work_item WHERE id = $1', [
        id,
      ]);
      expect(row).toEqual({ state: 'in_progress', rev: 2 });
      expect(
        (await callWork(c, 'state', task, { item: id, to: 'blocked', expect_rev: 2 })).item.rev,
      ).toBe(3);
      // An outsider with a wrong rev still learns nothing but not found.
      const outsider = {
        fn: 'state' as const,
        taskId: await taskOf(c, OUTSIDER),
        args: { item: id, to: 'open', expect_rev: 99 },
      };
      await expectWorkRefused(c, outsider, 'work_item_not_found');
    });
  });

  it('refuses a state call from an unknown task and appends nothing', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const args = { item: id, to: 'in_progress' };
      await expectWorkRefused(
        c,
        { fn: 'state', taskId: randomUlid(), args },
        'work_item_task_unknown',
      );
      const events = await adminRows(c, EVENTS);
      expect(events).toHaveLength(0);
    });
  });
});
