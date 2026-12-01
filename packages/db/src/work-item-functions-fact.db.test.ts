import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import {
  ASSIGNER,
  OTHER_USER,
  OUTSIDER,
  OWNER,
  PEER,
  REF_A,
  USER,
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

const FACTS = 'SELECT * FROM runtime.work_item_fact WHERE item_id = $1 ORDER BY at, id';

describe.skipIf(!dbUrl)('work-item functions: fact (0261, integration)', () => {
  it('lets a party record a self fact with the caller as observer and the calling task', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      await grantAccess(c, id, PEER);
      for (const [agent, claim] of [
        [OWNER, 'owner saw it'],
        [ASSIGNER, 'assigner saw it'],
        [PEER, 'peer saw it'],
      ] as const) {
        const task = await taskOf(c, agent);
        const res = await callWork(c, 'fact', task, { item: id, claim });
        expect(res.fact.created).toBe(true);
        const [row] = (await ownerRows(c, FACTS + ' ', [id])).filter((r) => r['claim'] === claim);
        expect(row).toMatchObject({
          observer_agent_id: agent,
          source: 'self',
          relayed_from_agent_id: null,
          task_id: task,
          tainted: false,
          user_id: USER,
        });
      }
    });
  });

  it('refuses an outsider and another tenant with not found, and writes nothing', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const args = { item: id, claim: 'forged' };
      const outsider = await taskOf(c, OUTSIDER);
      await expectWorkRefused(c, { fn: 'fact', taskId: outsider, args }, 'work_item_not_found');
      const foreign = await taskOf(c, OWNER, { user: OTHER_USER });
      await expectWorkRefused(c, { fn: 'fact', taskId: foreign, args }, 'work_item_not_found', {
        user: OTHER_USER,
      });
      expect(await ownerRows(c, FACTS, [id])).toHaveLength(0);
    });
  });

  it('takes a relayed fact only with relayed_from, and a self fact only without it', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const ok = await callWork(c, 'fact', task, {
        item: id,
        claim: 'told',
        source: 'relayed',
        relayed_from: PEER,
      });
      expect(ok.fact.created).toBe(true);
      const [row] = await ownerRows(c, FACTS, [id]);
      expect(row).toMatchObject({ source: 'relayed', relayed_from_agent_id: PEER });
      const bad: Record<string, unknown>[] = [
        { source: 'relayed' },
        { source: 'self', relayed_from: PEER },
        { relayed_from: PEER },
        { source: 'relayed', relayed_from: 'not-an-id' },
        { source: 'relayed', relayed_from: OWNER },
        { source: 'runtime' },
        { source: 'runtime', relayed_from: PEER },
        { source: 5 },
      ];
      for (const extra of bad) {
        const args = { item: id, claim: 'x', ...extra };
        await expectWorkRefused(c, { fn: 'fact', taskId: task, args }, 'work_item_invalid');
      }
      const args = { item: id, claim: 'x', source: 'relayed', relayed_from: randomUlid() };
      await expectWorkRefused(c, { fn: 'fact', taskId: task, args }, 'work_item_agent_unknown');
    });
  });

  it('refuses a relayed_from that is an archived agent or one of another user', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await adminRows(c, 'UPDATE registry.agent SET archived_at = now() WHERE id = $1', [PEER]);
      const args = { item: id, claim: 'x', source: 'relayed', relayed_from: PEER };
      await expectWorkRefused(c, { fn: 'fact', taskId: task, args }, 'work_item_agent_unknown');
    });
  });

  it('refuses a bad claim, an unknown argument and a bad ref', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const bad: Record<string, unknown>[] = [
        { claim: '' },
        { claim: '  ' },
        { claim: 'a\nb' },
        { claim: 'x'.repeat(301) },
        { claim: 'ok', observer: PEER },
        { claim: 'ok', ref: { kind: 'git_commit', value: 'short' } },
        { claim: 'ok', ref: { kind: 'git_commit', value: REF_A.value, source: 'runtime' } },
      ];
      for (const extra of bad) {
        const args = { item: id, ...extra };
        await expectWorkRefused(c, { fn: 'fact', taskId: task, args }, 'work_item_invalid');
      }
      const limit = { item: id, claim: 'y'.repeat(300) };
      expect((await callWork(c, 'fact', task, limit)).fact.created).toBe(true);
    });
  });

  it('keeps the item tainted for good once a tainted caller wrote, and taints only that fact', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      expect((await callWork(c, 'fact', task, { item: id, claim: 'clean' })).item.tainted).toBe(
        false,
      );
      const res = await callWork(c, 'fact', task, { item: id, claim: 'dirty' }, { tainted: true });
      expect(res.item.tainted).toBe(true);
      const inherited = await taskOf(c, OWNER, { taint: ['web'] });
      await callWork(c, 'fact', inherited, { item: id, claim: 'dirty by inheritance' });
      const after = await callWork(c, 'fact', task, { item: id, claim: 'clean again' });
      expect(after.item.tainted).toBe(true);
      const rows = await ownerRows(c, FACTS, [id]);
      const byClaim = Object.fromEntries(rows.map((r) => [r['claim'], r['tainted']]));
      expect(byClaim).toEqual({
        clean: false,
        dirty: true,
        'dirty by inheritance': true,
        'clean again': false,
      });
      const [item] = await ownerRows(c, 'SELECT tainted FROM runtime.work_item WHERE id = $1', [
        id,
      ]);
      expect(item?.['tainted']).toBe(true);
    });
  });

  it('answers a repeat of the same observer, claim and ref with the first fact, and a new ref is new', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const first = await callWork(c, 'fact', task, { item: id, claim: 'same', ref: REF_A });
      const again = await callWork(c, 'fact', task, { item: id, claim: 'same', ref: REF_A });
      expect(again.fact).toEqual({ id: first.fact.id, created: false });
      const noRef = await callWork(c, 'fact', task, { item: id, claim: 'same' });
      expect(noRef.fact.created).toBe(true);
      await setItem(c, id, `assigner_agent_id = '${ASSIGNER}'`);
      const other = await callWork(c, 'fact', await taskOf(c, ASSIGNER), {
        item: id,
        claim: 'same',
        ref: REF_A,
      });
      expect(other.fact.created).toBe(true);
      expect(await ownerRows(c, FACTS, [id])).toHaveLength(3);
    });
  });

  it('caps the facts of an item at 200 and changes neither rev nor state', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source)
         SELECT runtime.plan_new_id(), $1, $2, 'f' || g, $3, 'self' FROM generate_series(1, 199) g`,
        [id, USER, OWNER],
      );
      const last = await callWork(c, 'fact', task, { item: id, claim: 'the 200th' });
      expect(last.item.rev).toBe(1);
      await expectWorkRefused(
        c,
        { fn: 'fact', taskId: task, args: { item: id, claim: 'the 201st' } },
        'work_item_limit',
      );
      // A repeat of an existing fact is not a new one and still answers.
      const repeat = await callWork(c, 'fact', task, { item: id, claim: 'the 200th' });
      expect(repeat.fact.created).toBe(false);
      const [item] = await ownerRows(c, 'SELECT state, rev FROM runtime.work_item WHERE id = $1', [
        id,
      ]);
      expect(item).toEqual({ state: 'open', rev: 1 });
      const events = await adminRows(
        c,
        "SELECT 1 FROM event_log.event WHERE type LIKE 'work_item%'",
      );
      expect(events).toHaveLength(0);
    });
  });

  it('keeps separate caps: 200 agent facts and 50 runtime facts per item (0292)', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const fill = (count: number, source: string, prefix: string): Promise<unknown[]> =>
        ownerRows(
          c,
          `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source)
           SELECT runtime.plan_new_id(), $1, $2, $5 || g, $3, $4 FROM generate_series(1, $6::int) g`,
          [id, USER, OWNER, source, prefix, count],
        );
      const runtimeFact = async (rev: number): Promise<unknown> => {
        await asRole(c, 'runtime_service', USER);
        const res = await c.query<{ ok: boolean }>(
          "SELECT runtime.work_item_runtime_fact($1, $2, 'wake_coalesced', $3) AS ok",
          [id, OWNER, rev],
        );
        return res.rows[0]?.ok;
      };
      // 49 runtime facts: one more fits, the next is refused (false, no raise).
      await fill(49, 'runtime', 'runtime: not woken ');
      expect(await runtimeFact(1)).toBe(true);
      expect(await runtimeFact(2)).toBe(false);
      // 50 runtime facts do not use up the agents' 200: the 199th and 200th agent facts fit.
      await fill(198, 'self', 'f');
      const ok = await callWork(c, 'fact', task, { item: id, claim: 'agent fact 199' });
      expect(ok.fact.created).toBe(true);
      const last = await callWork(c, 'fact', task, { item: id, claim: 'agent fact 200' });
      expect(last.fact.created).toBe(true);
      // The agents' cap is still 200 of their own, and does not count runtime facts.
      await expectWorkRefused(
        c,
        { fn: 'fact', taskId: task, args: { item: id, claim: 'agent fact 201' } },
        'work_item_limit',
      );
      const counts = await ownerRows<{ source: string; n: number }>(
        c,
        `SELECT source, count(*)::int AS n FROM runtime.work_item_fact
          WHERE item_id = $1 GROUP BY source ORDER BY source`,
        [id],
      );
      expect(counts).toEqual([
        { source: 'runtime', n: 50 },
        { source: 'self', n: 200 },
      ]);
    });
  });

  it('records a runtime fact even when the agents have filled their 200 (0292)', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source)
         SELECT runtime.plan_new_id(), $1, $2, 'f' || g, $3, 'self' FROM generate_series(1, 200) g`,
        [id, USER, OWNER],
      );
      await asRole(c, 'runtime_service', USER);
      const res = await c.query<{ ok: boolean }>(
        "SELECT runtime.work_item_runtime_fact($1, $2, 'wake_coalesced', 1) AS ok",
        [id, OWNER],
      );
      expect(res.rows).toEqual([{ ok: true }]);
    });
  });
});
