import { workItemTransitionedPayloadSchema } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { PG_INSUFFICIENT_PRIVILEGE, asTenant, dbUrl, expectDenied } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import {
  OTHER_USER,
  OWNER,
  PEER,
  REF_A,
  REF_B,
  SHA_A,
  SHA_B,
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

const REFS = 'SELECT * FROM policy.work_item_pr_refs($1, $2)';
const EVENTS =
  "SELECT payload FROM event_log.event WHERE type = 'work_item.transitioned' ORDER BY id";
const PR = { repo: 'code.example.org/Team/App', number: 7 };
const KEY = 'code.example.org/team/app';

/** The refs the Guard's role reads for `repo` and `number` under `user` (null: no tenant set). */
async function guardRefs(
  c: pg.Client,
  user: string | null,
  repo = KEY,
  number = 7,
): Promise<string[]> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user ?? '']);
  await c.query('SET LOCAL ROLE policy_owner');
  const res = await c.query<{ work_item_pr_refs: string }>(REFS, [repo, number]);
  await c.query('RESET ROLE');
  return res.rows.map((r) => r.work_item_pr_refs);
}

describe.skipIf(!dbUrl)('work-item pull request link (0267, integration)', () => {
  it('sets, changes and clears the link as the owner, folding the key, bumping rev and appending events', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const set = await callWork(c, 'update', task, { item: id, pr: PR });
      expect(set.item).toMatchObject({ rev: 2, pr: { repo: KEY, number: 7 }, ref: null });
      const moved = await callWork(c, 'update', task, {
        item: id,
        pr: { repo: KEY, number: 8 },
        expect_rev: 2,
      });
      expect(moved.item).toMatchObject({ rev: 3, pr: { repo: KEY, number: 8 } });
      const cleared = await callWork(c, 'update', task, { item: id, pr: null });
      expect(cleared.item).toMatchObject({ rev: 4, pr: null });
      const events = (await adminRows(c, EVENTS)).map((e) =>
        workItemTransitionedPayloadSchema.parse(e['payload']),
      );
      // The create appends no event: one per change.
      expect(events).toHaveLength(3);
      for (const e of events) expect(e).toMatchObject({ refChanged: true });
      const shown = await callWork(c, 'show', task, { item: id });
      expect(shown.item.pr).toBeNull();
    });
  });

  it('changes the ref and the link together, and leaves the one that is left out', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c, OWNER, { title: 'Pinned', ref: REF_A });
      const both = await callWork(c, 'update', task, { item: id, ref: REF_B, pr: PR });
      expect(both.item).toMatchObject({ rev: 2, ref: REF_B, pr: { repo: KEY, number: 7 } });
      const refOnly = await callWork(c, 'update', task, { item: id, ref: REF_A });
      expect(refOnly.item).toMatchObject({ rev: 3, ref: REF_A, pr: { repo: KEY, number: 7 } });
      const prOnly = await callWork(c, 'update', task, { item: id, pr: null });
      expect(prOnly.item).toMatchObject({ rev: 4, ref: REF_A, pr: null });
    });
  });

  it('answers the same link again with no rev bump and no event', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await callWork(c, 'update', task, { item: id, pr: PR });
      const again = await callWork(c, 'update', task, { item: id, pr: { ...PR, repo: KEY } });
      expect(again.item.rev).toBe(2);
      expect((await callWork(c, 'update', task, { item: id, pr: null })).item.rev).toBe(3);
      expect((await callWork(c, 'update', task, { item: id, pr: null })).item.rev).toBe(3);
      expect(await adminRows(c, EVENTS)).toHaveLength(2);
    });
  });

  it('keeps the ref-only update of 0262 working, and refuses an update that changes nothing named', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      expect((await callWork(c, 'update', task, { item: id, ref: REF_A })).item.rev).toBe(2);
      await expectWorkRefused(
        c,
        { fn: 'update', taskId: task, args: { item: id } },
        'work_item_invalid',
      );
    });
  });

  it('refuses a non-owner, an outsider and a done item, and a bad link', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      await grantAccess(c, id, PEER);
      const peer = {
        fn: 'update' as const,
        taskId: await taskOf(c, PEER),
        args: { item: id, pr: PR },
      };
      await expectWorkRefused(c, peer, 'work_item_not_allowed');
      const bad: unknown[] = [
        { repo: 'no-slash', number: 7 },
        { repo: 'code.example.org/team', number: 7 },
        { repo: 'code.example.org/team/app.git', number: 7 },
        { repo: 'code.example.org/team/app/extra', number: 7 },
        { repo: 'https://code.example.org/team/app', number: 7 },
        { repo: 'code.example.org/te am/app', number: 7 },
        { repo: KEY, number: 0 },
        { repo: KEY, number: -1 },
        { repo: KEY, number: 2147483648 },
        { repo: KEY, number: 1.5 },
        { repo: KEY, number: '7' },
        { repo: KEY },
        { number: 7 },
        { repo: KEY, number: 7, extra: true },
        'x',
        [],
      ];
      for (const pr of bad) {
        await expectWorkRefused(
          c,
          { fn: 'update', taskId: task, args: { item: id, pr } },
          'work_item_invalid',
        );
      }
      expect(
        (await callWork(c, 'update', task, { item: id, pr: { repo: KEY, number: 2147483647 } }))
          .item.rev,
      ).toBe(2);
      await expectWorkRefused(
        c,
        { fn: 'update', taskId: task, args: { item: id, pr: PR, expect_rev: 9 } },
        'work_item_rev_mismatch',
      );
      await setItem(c, id, "state = 'done', done_at = now()");
      await expectWorkRefused(
        c,
        { fn: 'update', taskId: task, args: { item: id, pr: null } },
        'work_item_done',
      );
    });
  });

  it('taints the item when the caller is tainted, and never makes it clean again', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const dirty = await callWork(c, 'update', task, { item: id, pr: PR }, { tainted: true });
      expect(dirty.item.tainted).toBe(true);
      const clean = await callWork(c, 'update', task, { item: id, pr: null });
      expect(clean.item).toMatchObject({ tainted: true, pr: null });
      const other = await createItem(c, OWNER, { title: 'Clean' });
      const stays = await callWork(c, 'update', other.task, { item: other.id, pr: PR });
      expect(stays.item.tainted).toBe(false);
    });
  });

  it('keeps both columns NULL or both set, and the number in range', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      for (const [set, ck] of [
        [`pr_repo_key = '${KEY}'`, 'work_item_pr_pair_ck'],
        ['pr_number = 7', 'work_item_pr_pair_ck'],
        [`pr_repo_key = '${KEY}', pr_number = 0`, 'work_item_pr_ok_ck'],
        [`pr_repo_key = 'Code.Example.org/team/app', pr_number = 7`, 'work_item_pr_ok_ck'],
        [`pr_repo_key = 'not a key', pr_number = 7`, 'work_item_pr_ok_ck'],
      ] as const) {
        await c.query('SAVEPOINT pr_ck');
        await expect(setItem(c, id, set)).rejects.toMatchObject({ constraint: ck });
        await c.query('ROLLBACK TO pr_ck');
      }
      await setItem(c, id, `pr_repo_key = '${KEY}', pr_number = 7`);
    });
  });

  it("gives the Guard's role the refs of the user's linked, pinned, not done items of that pull request only", async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const a = await createItem(c, OWNER, { title: 'A', ref: REF_A });
      const b = await createItem(c, PEER, { title: 'B', ref: REF_B });
      await callWork(c, 'update', a.task, { item: a.id, pr: PR });
      await callWork(c, 'update', b.task, { item: b.id, pr: PR });
      expect((await guardRefs(c, USER)).sort()).toEqual([SHA_A, SHA_B]);
      // The key folds, the number must be the same.
      expect((await guardRefs(c, USER, 'Code.Example.org/TEAM/App')).sort()).toEqual([
        SHA_A,
        SHA_B,
      ]);
      expect(await guardRefs(c, USER, KEY, 8)).toEqual([]);
      expect(await guardRefs(c, USER, 'code.example.org/team/other')).toEqual([]);
      // Another tenant and an unset tenant see nothing.
      expect(await guardRefs(c, OTHER_USER)).toEqual([]);
      expect(await guardRefs(c, null)).toEqual([]);
      expect(await guardRefs(c, '')).toEqual([]);
      // An item with no pinned ref gives no row; a done item gives none.
      await callWork(c, 'update', a.task, { item: a.id, ref: null });
      expect(await guardRefs(c, USER)).toEqual([SHA_B]);
      await setItem(c, b.id, "state = 'done', done_at = now()");
      expect(await guardRefs(c, USER)).toEqual([]);
    });
  });

  it("does not show another tenant's item to the Guard, whatever its link", async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c, OWNER, { title: 'Mine', ref: REF_A });
      await ownerRows(
        c,
        `INSERT INTO runtime.work_item (id, user_id, title, owner_agent_id, ref_kind, ref_value,
           ref_source, pr_repo_key, pr_number)
         VALUES ($1, $2, 'Theirs', $3, 'git_commit', $4, 'self', $5, 7)`,
        ['0'.repeat(25) + 'Z', OTHER_USER, OWNER, SHA_B, KEY],
        OTHER_USER,
      );
      await setItem(c, id, `pr_repo_key = '${KEY}', pr_number = 7`);
      expect(await guardRefs(c, USER)).toEqual([SHA_A]);
      expect(await guardRefs(c, OTHER_USER)).toEqual([SHA_B]);
    });
  });

  it('is a SECURITY DEFINER of runtime_owner, closed to PUBLIC and open to policy_owner only', async () => {
    await planTx(async (c) => {
      const meta = await c.query(
        `SELECT p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner,
                has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS policy_owner_exec,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('agent_worker_work_item', p.oid, 'EXECUTE') AS worker_exec,
                p.proconfig AS config
         FROM pg_proc p WHERE p.oid = 'policy.work_item_pr_refs(text, integer)'::regprocedure`,
      );
      expect(meta.rows).toEqual([
        {
          definer: true,
          owner: 'runtime_owner',
          policy_owner_exec: true,
          public_exec: false,
          worker_exec: false,
          config: ['search_path=pg_catalog, runtime, pg_temp'],
        },
      ]);
      // The worker's login inherits agent_worker_work_item; it must not reach the function either.
      const login = await c.query(
        `SELECT has_function_privilege(r.rolname, 'policy.work_item_pr_refs(text, integer)', 'EXECUTE') AS ok
         FROM pg_roles r WHERE r.rolname = 'magnet_agent_worker'`,
      );
      expect(login.rows.every((r) => r.ok === false)).toBe(true);
      for (const role of ['agent_worker_work_item', 'scheduler_service', 'runtime_service']) {
        await asTenant(c, USER);
        await c.query('RESET ROLE');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, REFS, [KEY, 7], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
      }
    });
  });
});
