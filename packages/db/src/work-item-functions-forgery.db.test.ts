import { describe, expect, it } from 'vitest';
import { dbUrl, randomUlid } from './__fixtures__/db.js';
import { planTx, seedSubAgent } from './__fixtures__/plan.js';
import {
  OTHER_USER,
  OWNER,
  PEER,
  REF_A,
  USER,
  WORK_ROLE,
  adminRows,
  createItem,
  expectWorkRefused,
  ownerRows,
  registerAll,
  taskOf,
  type WorkArgs,
  type WorkFn,
} from './__fixtures__/work-item-fn.js';

const PG_INSUFFICIENT_PRIVILEGE = '42501';
const ITEM =
  'SELECT rev, state, owner_agent_id, assigner_agent_id, ref_value FROM runtime.work_item WHERE id = $1';
const EVENTS = "SELECT id FROM event_log.event WHERE type = 'work_item.transitioned'";
const FACTS = 'SELECT id FROM runtime.work_item_fact WHERE item_id = $1';

/** One valid call of each worker function on `item`, so only the caller can make it fail. */
function callsOn(item: string): { fn: WorkFn; args: WorkArgs }[] {
  return [
    { fn: 'create', args: { title: 'x' } },
    { fn: 'show', args: { item } },
    { fn: 'list', args: {} },
    { fn: 'fact', args: { item, claim: 'c' } },
    { fn: 'state', args: { item, to: 'in_progress' } },
    { fn: 'handoff', args: { item, agent: PEER } },
    { fn: 'update', args: { item, ref: REF_A } },
  ];
}

describe.skipIf(!dbUrl)('work-item functions: forged callers (0261, 0262, integration)', () => {
  it('refuses every worker function for an unknown task id, and changes nothing', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const before = await ownerRows(c, ITEM, [id]);
      for (const call of callsOn(id)) {
        await expectWorkRefused(c, { ...call, taskId: randomUlid() }, 'work_item_task_unknown');
      }
      expect(await ownerRows(c, ITEM, [id])).toEqual(before);
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
      expect(await ownerRows(c, FACTS, [id])).toHaveLength(0);
    });
  });

  it('refuses every worker function for another user’s task, a wrong app.user_id and an empty one', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id, task } = await createItem(c);
      const before = await ownerRows(c, ITEM, [id]);
      const theirs = await taskOf(c, OWNER, { user: OTHER_USER });
      for (const call of callsOn(id)) {
        // A task of another user, called under this user.
        await expectWorkRefused(c, { ...call, taskId: theirs }, 'work_item_task_unknown');
        // This user's task, called under another user and under none.
        await expectWorkRefused(c, { ...call, taskId: task }, 'work_item_task_unknown', {
          user: OTHER_USER,
        });
        await expectWorkRefused(c, { ...call, taskId: task }, 'work_item_task_unknown', {
          user: '',
        });
      }
      expect(await ownerRows(c, ITEM, [id])).toEqual(before);
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
      expect(await ownerRows(c, FACTS, [id])).toHaveLength(0);
    });
  });

  it('refuses every worker function from a sub-agent task, and changes nothing', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const before = await ownerRows(c, ITEM, [id]);
      const sub = await seedSubAgent(c, USER, OWNER);
      for (const call of callsOn(id)) {
        await expectWorkRefused(c, { ...call, taskId: sub }, 'work_item_lead_only');
      }
      expect(await ownerRows(c, ITEM, [id])).toEqual(before);
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
      expect(await ownerRows(c, FACTS, [id])).toHaveLength(0);
    });
  });
});

/** The functions of 0262 and who may execute each (besides the owner, runtime_owner). */
const GRANTS_0262: Record<string, { definer: boolean; roles: string[] }> = {
  work_edge_ok: { definer: false, roles: [] },
  work_may_move: { definer: false, roles: [] },
  work_recipients: { definer: false, roles: [] },
  work_emit: { definer: false, roles: [] },
  work_grant: { definer: false, roles: [] },
  work_args_item_ok: { definer: false, roles: [] },
  work_item_state: { definer: true, roles: [WORK_ROLE] },
  work_item_handoff: { definer: true, roles: [WORK_ROLE] },
  work_item_update: { definer: true, roles: [WORK_ROLE] },
  work_item_snapshot: { definer: true, roles: ['runtime_service'] },
};

describe.skipIf(!dbUrl)('work-item functions: EXECUTE on the 0262 functions (integration)', () => {
  it('owns each function by runtime_owner and grants EXECUTE exactly as listed, never to PUBLIC', async () => {
    await planTx(async (c) => {
      const res = await c.query<{
        name: string;
        owner: string;
        definer: boolean;
        config: string[] | null;
        roles: string[];
        public_execute: boolean;
      }>(
        `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
                p.proconfig AS config,
                coalesce((SELECT array_agg(pg_get_userbyid(a.grantee)::text ORDER BY 1)
                  FROM aclexplode(p.proacl) a
                  WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner), '{}') AS roles,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
           FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
             AND p.proname = ANY($1)`,
        [Object.keys(GRANTS_0262)],
      );
      expect(res.rows.map((r) => r.name).sort()).toEqual(Object.keys(GRANTS_0262).sort());
      for (const f of res.rows) {
        const want = GRANTS_0262[f.name];
        expect(f.owner, f.name).toBe('runtime_owner');
        expect(f.public_execute, f.name).toBe(false);
        expect(f.definer, f.name).toBe(want?.definer);
        expect(f.roles, f.name).toEqual(want?.roles);
        if (f.definer) {
          // A definer pins its search_path; pg_temp last for the runtime ones.
          expect(
            f.config?.some((s) => s.startsWith('search_path=')),
            f.name,
          ).toBe(true);
        }
      }
    });
  });

  it('leaves no function of the runtime work_ family open to PUBLIC or unlisted', async () => {
    await planTx(async (c) => {
      const res = await c.query<{ name: string }>(
        `SELECT p.proname AS name FROM pg_proc p
          WHERE p.pronamespace = 'runtime'::regnamespace AND p.proname LIKE 'work\\_%'
            AND p.proname <> 'work_ref_ok' AND has_function_privilege('public', p.oid, 'EXECUTE')`,
      );
      // work_ref_ok (0260) is the pure CHECK helper of the item table and stays callable.
      expect(res.rows).toEqual([]);
      // A function added later must be given its own grant test: this list is the whole family.
      const all = await c.query<{ name: string }>(
        `SELECT DISTINCT p.proname AS name FROM pg_proc p
          WHERE p.pronamespace = 'runtime'::regnamespace AND p.proname LIKE 'work\\_%'
          ORDER BY 1`,
      );
      const known = [
        'work_actor',
        'work_agent_live',
        'work_args_ok',
        'work_item_create',
        'work_item_fact',
        'work_item_json',
        'work_item_list',
        'work_item_purge_users',
        'work_item_runtime_fact',
        'work_item_show',
        'work_load',
        'work_pr_arg_ok',
        'work_ref_arg_ok',
        'work_ref_ok',
        'work_rev_ok',
        'work_text_ok',
        'work_ulid_ok',
        ...Object.keys(GRANTS_0262),
      ].sort();
      expect(all.rows.map((r) => r.name)).toEqual(known);
    });
  });

  it('refuses the worker role every 0262 helper and snapshot, and other roles every worker function', async () => {
    await planTx(async (c) => {
      await registerAll(c);
      const { id } = await createItem(c);
      const task = await taskOf(c, OWNER);
      const asRoleCall = async (role: string, call: string): Promise<void> => {
        await c.query('RESET ROLE');
        await c.query("SELECT set_config('app.user_id', $1, true)", [USER]);
        await c.query(`SET LOCAL ROLE ${role}`);
        await c.query('SAVEPOINT denied');
        await expect(c.query(`SELECT ${call}`), `${role}: ${call}`).rejects.toMatchObject({
          code: PG_INSUFFICIENT_PRIVILEGE,
        });
        await c.query('ROLLBACK TO denied');
      };
      const helpers = [
        "runtime.work_edge_ok('open', 'waiting')",
        `runtime.work_args_item_ok('{}'::jsonb, ARRAY['item'])`,
        `runtime.work_recipients(ARRAY['${PEER}'], '${OWNER}')`,
        `runtime.work_item_snapshot('${id}', '${OWNER}')`,
      ];
      for (const call of helpers) await asRoleCall(WORK_ROLE, call);
      const workerCalls = [
        `runtime.work_item_state('${task}', '{"item":"${id}","to":"in_progress"}', false)`,
        `runtime.work_item_handoff('${task}', '{"item":"${id}","agent":"${PEER}"}', false)`,
        `runtime.work_item_update('${task}', '{"item":"${id}","ref":null}', false)`,
      ];
      for (const role of ['runtime_service', 'agent_worker_writer', 'policy_owner']) {
        for (const call of workerCalls) await asRoleCall(role, call);
      }
      expect(await adminRows(c, EVENTS)).toHaveLength(0);
    });
  });
});
