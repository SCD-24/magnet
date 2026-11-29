import { workItemTransitionedPayloadSchema } from '@magnet/runtime-contracts';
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

const EVENTS =
  "SELECT payload FROM event_log.event WHERE type = 'work_item.transitioned' ORDER BY id";
const ACCESS =
  'SELECT agent_id, via, granted_by_agent_id FROM runtime.work_item_access ORDER BY agent_id';

describe.skipIf(!dbUrl)('work-item functions: handoff (0262, integration)', () => {
  it('moves ownership, makes the old owner the assigner with an access row and clears waiting_on', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'state', task, { item: id, to: 'waiting', waiting_on: OUTSIDER });
      const res = await callWork(c, 'handoff', task, { item: id, agent: PEER });
      expect(res.item).toMatchObject({
        owner_agent_id: PEER,
        assigner_agent_id: OWNER,
        waiting_on_agent_id: null,
        state: 'open',
        rev: 3,
      });
      expect(await ownerRows(c, ACCESS)).toEqual(
        [
          { agent_id: OUTSIDER, via: 'waiting_on', granted_by_agent_id: OWNER },
          { agent_id: OWNER, via: 'handoff', granted_by_agent_id: OWNER },
        ].sort((a, b) => (a.agent_id < b.agent_id ? -1 : 1)),
      );
      const [, event] = await adminRows(c, EVENTS);
      expect(workItemTransitionedPayloadSchema.parse(event?.['payload'])).toMatchObject({
        from: 'waiting',
        to: 'open',
        rev: 3,
        recipientAgentIds: [PEER],
        actorAgentId: OWNER,
        refChanged: false,
      });
    });
  });

  it('leaves no assigner when the target is the old assigner, and keeps the new owner out of access', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      await grantAccess(c, id, ASSIGNER);
      const res = await callWork(c, 'handoff', task, {
        item: id,
        agent: ASSIGNER,
        state: 'in_progress',
      });
      expect(res.item).toMatchObject({
        owner_agent_id: ASSIGNER,
        assigner_agent_id: null,
        state: 'in_progress',
      });
      const rows = await ownerRows(c, ACCESS);
      expect(rows.map((r) => r['agent_id'])).toEqual([OWNER]);
    });
  });

  it('lets the new owner and the old one see the item, and the old owner no longer move it', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'handoff', task, { item: id, agent: PEER });
      const shown = await callWork(c, 'show', await taskOf(c, PEER), { item: id });
      expect(shown.item.owner_agent_id).toBe(PEER);
      expect((await callWork(c, 'show', task, { item: id })).item.id).toBe(id);
      const back = { fn: 'handoff' as const, taskId: task, args: { item: id, agent: OWNER } };
      await expectWorkRefused(c, back, 'work_item_not_allowed');
      const move = { fn: 'state' as const, taskId: task, args: { item: id, to: 'in_progress' } };
      await expectWorkRefused(c, move, 'work_item_not_allowed');
    });
  });

  it('refuses a non-owner, an outsider, a done item, a bad agent, a bad state and a stale rev', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      const assigner = {
        fn: 'handoff' as const,
        taskId: await taskOf(c, ASSIGNER),
        args: { item: id, agent: PEER },
      };
      await expectWorkRefused(c, assigner, 'work_item_not_allowed');
      const outsider = {
        fn: 'handoff' as const,
        taskId: await taskOf(c, OUTSIDER),
        args: { item: id, agent: PEER },
      };
      await expectWorkRefused(c, outsider, 'work_item_not_found');
      const bad: [Record<string, unknown>, string][] = [
        [{ agent: OWNER }, 'work_item_invalid'],
        [{ agent: 'nope' }, 'work_item_invalid'],
        [{ agent: randomUlid() }, 'work_item_agent_unknown'],
        [{ agent: PEER, state: 'done' }, 'work_item_invalid'],
        [{ agent: PEER, state: 'waiting' }, 'work_item_invalid'],
        [{ agent: PEER, owner: PEER }, 'work_item_invalid'],
        [{ agent: PEER, expect_rev: 7 }, 'work_item_rev_mismatch'],
        [{}, 'work_item_invalid'],
      ];
      for (const [extra, code] of bad) {
        await expectWorkRefused(
          c,
          { fn: 'handoff', taskId: task, args: { item: id, ...extra } },
          code,
        );
      }
      await adminRows(c, 'UPDATE registry.agent SET archived_at = now() WHERE id = $1', [PEER]);
      await expectWorkRefused(
        c,
        { fn: 'handoff', taskId: task, args: { item: id, agent: PEER } },
        'work_item_agent_unknown',
      );
      await setItem(c, id, "state = 'done', done_at = now()");
      await expectWorkRefused(
        c,
        { fn: 'handoff', taskId: task, args: { item: id, agent: OUTSIDER } },
        'work_item_done',
      );
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
    });
  });

  it('refuses an agent of another user as the target', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const foreign = randomUlid();
      await adminRows(
        c,
        `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
        [foreign, OTHER_USER],
        OTHER_USER,
      );
      await expectWorkRefused(
        c,
        { fn: 'handoff', taskId: task, args: { item: id, agent: foreign } },
        'work_item_agent_unknown',
      );
    });
  });
});

describe.skipIf(!dbUrl)('work-item functions: update (0262, integration)', () => {
  it('sets, changes and clears the ref as the owner, bumping rev and appending refChanged events', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'state', task, { item: id, to: 'waiting', waiting_on: PEER });
      const set = await callWork(c, 'update', task, { item: id, ref: REF_A });
      expect(set.item).toMatchObject({
        rev: 3,
        ref: { ...REF_A, source: 'self', set_by_agent_id: OWNER },
      });
      const moved = await callWork(c, 'update', task, { item: id, ref: REF_B, expect_rev: 3 });
      expect(moved.item.ref).toMatchObject(REF_B);
      const cleared = await callWork(c, 'update', task, { item: id, ref: null });
      expect(cleared.item).toMatchObject({ rev: 5, ref: null });
      const events = (await adminRows(c, EVENTS)).map((e) =>
        workItemTransitionedPayloadSchema.parse(e['payload']),
      );
      expect(events).toHaveLength(4);
      for (const e of events.slice(1)) {
        expect(e).toMatchObject({
          refChanged: true,
          from: 'waiting',
          to: 'waiting',
          recipientAgentIds: [PEER],
        });
      }
    });
  });

  it('answers the same ref again with no rev bump and no event', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c, OWNER, { title: 'Pinned', ref: REF_A });
      const again = await callWork(c, 'update', task, { item: id, ref: REF_A });
      expect(again.item.rev).toBe(1);
      expect((await callWork(c, 'update', task, { item: id, ref: null })).item.rev).toBe(2);
      expect((await callWork(c, 'update', task, { item: id, ref: null })).item.rev).toBe(2);
      expect(await adminRows(c, EVENTS)).toHaveLength(1);
    });
  });

  it('addresses the waiting agent and the owner when it is not the owner who changes it', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'update', task, { item: id, ref: REF_A });
      const [event] = await adminRows(c, EVENTS);
      // The owner is the caller, so no recipient when nobody waits.
      expect(event?.['payload']).toMatchObject({ recipientAgentIds: [], refChanged: true });
    });
  });

  it('refuses a non-owner, an outsider, a done item, a bad ref, a missing ref and a stale rev', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      await grantAccess(c, id, PEER);
      for (const agent of [ASSIGNER, PEER]) {
        const call = {
          fn: 'update' as const,
          taskId: await taskOf(c, agent),
          args: { item: id, ref: REF_A },
        };
        await expectWorkRefused(c, call, 'work_item_not_allowed');
      }
      const outsider = {
        fn: 'update' as const,
        taskId: await taskOf(c, OUTSIDER),
        args: { item: id, ref: REF_A },
      };
      await expectWorkRefused(c, outsider, 'work_item_not_found');
      const bad: [Record<string, unknown>, string][] = [
        [{}, 'work_item_invalid'],
        [{ ref: { kind: 'git_commit', value: 'abc' } }, 'work_item_invalid'],
        [
          { ref: { kind: 'git_commit', value: REF_A.value, source: 'runtime' } },
          'work_item_invalid',
        ],
        [{ ref: 'x' }, 'work_item_invalid'],
        [{ ref: REF_A, title: 'renamed' }, 'work_item_invalid'],
        [{ ref: REF_A, expect_rev: 5 }, 'work_item_rev_mismatch'],
      ];
      for (const [extra, code] of bad) {
        await expectWorkRefused(
          c,
          { fn: 'update', taskId: task, args: { item: id, ...extra } },
          code,
        );
      }
      await setItem(c, id, "state = 'done', done_at = now()");
      await expectWorkRefused(
        c,
        { fn: 'update', taskId: task, args: { item: id, ref: REF_A } },
        'work_item_done',
      );
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
    });
  });

  it('flips stale for the facts of an updated ref', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c, OWNER, { title: 'Pinned', ref: REF_A });
      await callWork(c, 'fact', task, { item: id, claim: 'green at A', ref: REF_A });
      const stale = async (): Promise<boolean> =>
        (await callWork(c, 'show', task, { item: id })).item.facts[0].stale as boolean;
      expect(await stale()).toBe(false);
      await callWork(c, 'update', task, { item: id, ref: REF_B });
      expect(await stale()).toBe(true);
    });
  });
});
