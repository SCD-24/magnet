import { describe, expect, it } from 'vitest';
import { dbUrl, PG_INSUFFICIENT_PRIVILEGE, randomUlid } from './__fixtures__/db.js';
import { planTx, seedSubAgent } from './__fixtures__/plan.js';
import {
  OTHER_USER,
  OWNER,
  PEER,
  REF_A,
  SHA_A,
  USER,
  WORK_ROLE,
  adminRows,
  callWork,
  createItem,
  expectWorkRefused,
  ownerRows,
  registerAll,
  setItem,
  taskOf,
} from './__fixtures__/work-item-fn.js';

/** Tables, helpers and runtime-only functions the worker role must not touch. */
const TABLES = ['work_item', 'work_item_access', 'work_item_fact'];

describe.skipIf(!dbUrl)('work-item functions: create and the caller (0261, integration)', () => {
  it('creates an open item at rev 1 owned by the caller, with no assigner, and binds the task', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const task = await taskOf(c, OWNER);
      const { item } = await callWork(c, 'create', task, { title: 'Fix the parser' });
      expect(item).toMatchObject({
        title: 'Fix the parser',
        state: 'open',
        rev: 1,
        owner_agent_id: OWNER,
        assigner_agent_id: null,
        waiting_on_agent_id: null,
        ref: null,
        tainted: false,
        origin_thread_id: null,
        origin_room_id: null,
      });
      const [row] = await ownerRows(
        c,
        'SELECT work_item_id, work_item_rev FROM runtime.task WHERE id = $1',
        [task],
      );
      expect(row).toEqual({ work_item_id: item.id, work_item_rev: 1 });
      const events = await adminRows(
        c,
        "SELECT 1 FROM event_log.event WHERE type LIKE 'work_item%'",
      );
      expect(events).toHaveLength(0);
    });
  });

  it('keeps the first binding of a task that creates a second item', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const first = await createItem(c);
      const second = await callWork(c, 'create', first.task, { title: 'Another' });
      const [row] = await ownerRows(c, 'SELECT work_item_id FROM runtime.task WHERE id = $1', [
        first.task,
      ]);
      expect(row?.['work_item_id']).toBe(first.id);
      expect(second.item.id).not.toBe(first.id);
    });
  });

  it('records a valid ref as the caller’s own, and refuses a bad one', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const task = await taskOf(c, OWNER);
      const { item } = await callWork(c, 'create', task, { title: 'Pinned', ref: REF_A });
      expect(item.ref).toMatchObject({ ...REF_A, source: 'self', set_by_agent_id: OWNER });
      expect(item.ref.set_at).not.toBeNull();
      const bad = [
        { kind: 'git_commit', value: 'abc' },
        { kind: 'svn_rev', value: SHA_A },
        { kind: 'git_commit', value: SHA_A.toUpperCase() },
        { kind: 'git_commit' },
        { kind: 'git_commit', value: SHA_A, source: 'runtime' },
        'git_commit',
      ];
      for (const ref of bad) {
        await expectWorkRefused(
          c,
          { fn: 'create', taskId: task, args: { title: 'x', ref } },
          'work_item_invalid',
        );
      }
    });
  });

  it('refuses a bad title or an unknown argument', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const task = await taskOf(c, OWNER);
      const titles = ['', '   ', 'a\nb', 'a\u2028b', 'x'.repeat(201), 5, null];
      for (const title of titles) {
        await expectWorkRefused(
          c,
          { fn: 'create', taskId: task, args: { title } },
          'work_item_invalid',
        );
      }
      const extra = { title: 'ok', owner_agent_id: PEER };
      await expectWorkRefused(c, { fn: 'create', taskId: task, args: extra }, 'work_item_invalid');
      await expectWorkRefused(c, { fn: 'create', taskId: task, args: {} }, 'work_item_invalid');
    });
  });

  it('takes the origin thread of the task’s source event, and the room when that thread is a room', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const plain = randomUlid();
      const room = randomUlid();
      await adminRows(c, "INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'r')", [
        room,
        USER,
      ]);
      const inPlain = await callWork(c, 'create', await taskOf(c, OWNER, { thread: plain }), {
        title: 'Plain',
      });
      expect(inPlain.item).toMatchObject({ origin_thread_id: plain, origin_room_id: null });
      const inRoom = await callWork(c, 'create', await taskOf(c, OWNER, { thread: room }), {
        title: 'Room',
      });
      expect(inRoom.item).toMatchObject({ origin_thread_id: room, origin_room_id: room });
    });
  });

  it('marks an item tainted when the caller is, by flag or by inherited taint', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const flagged = await callWork(
        c,
        'create',
        await taskOf(c, OWNER),
        { title: 'a' },
        { tainted: true },
      );
      expect(flagged.item.tainted).toBe(true);
      const inherited = await taskOf(c, OWNER, { taint: ['web'] });
      expect((await callWork(c, 'create', inherited, { title: 'b' })).item.tainted).toBe(true);
      const clean = await callWork(c, 'create', await taskOf(c, OWNER), { title: 'c' });
      expect(clean.item.tainted).toBe(false);
    });
  });

  it('caps the open items of an agent at 50, counts done ones out, and caps per agent', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const task = await taskOf(c, OWNER);
      for (let i = 0; i < 50; i += 1) await callWork(c, 'create', task, { title: `item ${i}` });
      await expectWorkRefused(
        c,
        { fn: 'create', taskId: task, args: { title: 'one more' } },
        'work_item_limit',
      );
      const [first] = await ownerRows(c, 'SELECT id FROM runtime.work_item ORDER BY id LIMIT 1');
      await setItem(c, first?.['id'] as string, "state = 'done', done_at = now()");
      await callWork(c, 'create', task, { title: 'room again' });
      const other = await callWork(c, 'create', await taskOf(c, PEER), { title: 'peer is free' });
      expect(other.item.owner_agent_id).toBe(PEER);
    });
  });

  it('refuses a forged or unknown task id, another user’s task and no tenant', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const args = { title: 'x' };
      await expectWorkRefused(
        c,
        { fn: 'create', taskId: randomUlid(), args },
        'work_item_task_unknown',
      );
      const theirs = await taskOf(c, OWNER, { user: OTHER_USER });
      await expectWorkRefused(c, { fn: 'create', taskId: theirs, args }, 'work_item_task_unknown');
      const own = await taskOf(c, OWNER);
      await expectWorkRefused(c, { fn: 'create', taskId: own, args }, 'work_item_task_unknown', {
        user: OTHER_USER,
      });
      await expectWorkRefused(c, { fn: 'create', taskId: own, args }, 'work_item_task_unknown', {
        user: '',
      });
    });
  });

  it('refuses every worker function from a sub-agent task', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const sub = await seedSubAgent(c, USER, OWNER);
      const calls = [
        { fn: 'create' as const, args: { title: 'x' } },
        { fn: 'show' as const, args: { item: id } },
        { fn: 'list' as const, args: {} },
        { fn: 'fact' as const, args: { item: id, claim: 'c' } },
      ];
      for (const call of calls) {
        await expectWorkRefused(c, { ...call, taskId: sub }, 'work_item_lead_only');
      }
    });
  });

  it('gives the worker role the four functions only: no table, no helper, no runtime-only function', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      await c.query('RESET ROLE');
      await c.query(`SET LOCAL ROLE ${WORK_ROLE}`);
      for (const table of TABLES) {
        await c.query('SAVEPOINT denied');
        await expect(c.query(`SELECT * FROM runtime.${table}`)).rejects.toMatchObject({
          code: PG_INSUFFICIENT_PRIVILEGE,
        });
        await c.query('ROLLBACK TO denied');
        await c.query('SAVEPOINT denied');
        await expect(
          c.query(`DELETE FROM runtime.${table} WHERE user_id = $1`, [USER]),
        ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
        await c.query('ROLLBACK TO denied');
      }
      const refused = [
        `runtime.work_actor('${id}', false)`,
        `runtime.work_item_json(NULL::runtime.work_item, 5)`,
        `runtime.work_load('${id}', ROW('${USER}', '${USER}', '${USER}', false, '{}')::runtime.work_caller, false)`,
      ];
      for (const call of refused) {
        await c.query('SAVEPOINT denied');
        await expect(c.query(`SELECT ${call}`)).rejects.toMatchObject({
          code: PG_INSUFFICIENT_PRIVILEGE,
        });
        await c.query('ROLLBACK TO denied');
      }
    });
  });

  it('closes every function to PUBLIC, owns it by runtime_owner and executes worker ones for the worker role', async () => {
    await planTx(async (c) => {
      const res = await c.query<{ name: string; owner: string; roles: string[] }>(
        `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner,
                coalesce((SELECT array_agg(DISTINCT pg_get_userbyid(a.grantee)::text)
                  FROM aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE'), '{}') AS roles
           FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
             AND p.proname ~ '^work_(actor|args_ok|ulid_ok|text_ok|ref_arg_ok|rev_ok|agent_live|load|item_(json|create|show|list|fact))$'`,
      );
      expect(res.rows).toHaveLength(13);
      for (const f of res.rows) {
        expect(f.owner, f.name).toBe('runtime_owner');
        const worker = /^work_item_(create|show|list|fact)$/.test(f.name);
        expect(
          f.roles.filter((r) => r !== 'runtime_owner'),
          f.name,
        ).toEqual(worker ? [WORK_ROLE] : []);
      }
    });
  });
});
