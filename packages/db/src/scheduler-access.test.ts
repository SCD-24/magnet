import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  EVENT_SQL,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  SCHED_EVENT_SQL,
  TRIGGER_SQL,
  ULID_LENGTH,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

/** Top of the ULID range: keeps fixtures after any real rows for pagination checks. */
const TOP = '7' + 'Z'.repeat(ULID_LENGTH - 3);
const top = (suffix: string): string => TOP + suffix;

describe.skipIf(!dbUrl)('task scheduler access (0016, integration)', () => {
  it('lets scheduler_service read triggers across tenants without app.user_id', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(TRIGGER_SQL, [fixture('1'), A, fixture('A')]);
      await asTenant(c, B);
      await c.query(TRIGGER_SQL, [fixture('2'), B, fixture('B')]);
      await asTenant(c, NO_TENANT);
      await c.query('SET LOCAL ROLE scheduler_service');
      const res = await c.query<{ id: string }>(
        'SELECT id FROM scheduling."trigger" WHERE id = ANY($1) ORDER BY id',
        [[fixture('1'), fixture('2')]],
      );
      expect(res.rows.map((r) => r.id)).toEqual([fixture('1'), fixture('2')]);
    });
  });

  it('restricts scheduler_service event inserts to scheduler system events', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE scheduler_service');
      await c.query(SCHED_EVENT_SQL, [fixture('1'), A, 'trigger.fired', 'task-scheduler']);
      await c.query(SCHED_EVENT_SQL, [fixture('2'), A, 'task.created', 'task-scheduler']);
      await expectDenied(
        c,
        SCHED_EVENT_SQL,
        [fixture('3'), A, 'message.received', 'task-scheduler'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        SCHED_EVENT_SQL,
        [fixture('4'), A, 'trigger.fired', 'agent-runtime'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        EVENT_SQL,
        [fixture('5'), A, 'trigger.fired', 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
          VALUES ($1, $2, 'trigger.fired', now(), 'task-scheduler', 'user')`,
        [fixture('6'), A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('lets scheduler_service insert runtime.task but not update it', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE scheduler_service');
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, requested_by, source_event_id)
         VALUES ($1, $2, $3, 'proactive', 0, 'scheduler', $4)`,
        [fixture('1'), fixture('A'), A, fixture('E')],
      );
      await expectDenied(
        c,
        "UPDATE runtime.task SET status = 'x' WHERE id = $1",
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('keeps policy and registry tables away from scheduler_service', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE scheduler_service');
      for (const table of [
        'policy."grant"',
        'policy.approval',
        'registry.agent',
        'registry."user"',
      ]) {
        await expectDenied(c, `SELECT 1 FROM ${table}`, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('lists active trigger sources across users, paginated, via registry_service', async () => {
    const insertUser = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
    const insertAgent = `INSERT INTO registry.agent (id, owner_id, active_definition_version, status)
      VALUES ($1, $2, $3, $4)`;
    const insertDef =
      'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, $2, $3)';
    const u1 = top('B1');
    const u2 = top('B2');
    const [a1, a2, a3, a4, a5] = ['A1', 'A2', 'A3', 'A4', 'A5'].map(top) as [
      string,
      string,
      string,
      string,
      string,
    ];
    await inTx(async (c) => {
      await asTenant(c, u1);
      await c.query(insertUser, [u1, `sched-${u1}`]);
      await asTenant(c, u2);
      await c.query(insertUser, [u2, `sched-${u2}`]);
      const specV = (n: number): string => JSON.stringify({ triggers: { cron: [`v${n}`] } });
      await asTenant(c, u1);
      await c.query(insertAgent, [a1, u1, 1, 'active']);
      await c.query(insertDef, [a1, 1, specV(1)]);
      await c.query(insertAgent, [a3, u1, 2, 'active']);
      await c.query(insertDef, [a3, 1, specV(0)]);
      await c.query(insertDef, [a3, 2, specV(3)]);
      await c.query(insertAgent, [a4, u1, null, 'active']);
      await c.query(insertAgent, [a5, u1, 1, 'paused']);
      await c.query(insertDef, [a5, 1, specV(5)]);
      await asTenant(c, u2);
      await c.query(insertAgent, [a2, u2, 1, 'active']);
      await c.query(insertDef, [a2, 1, specV(2)]);

      await asTenant(c, NO_TENANT);
      await c.query('SET LOCAL ROLE registry_service');
      const list = 'SELECT * FROM registry.list_trigger_sources($1, $2)';
      const page1 = await c.query(list, [top('A0'), 2]);
      expect(page1.rows).toEqual([
        { agent_id: a1, user_id: u1, definition_version: 1, triggers: { cron: ['v1'] } },
        { agent_id: a2, user_id: u2, definition_version: 1, triggers: { cron: ['v2'] } },
      ]);
      const page2 = await c.query(list, [a2, 10]);
      expect(page2.rows).toEqual([
        { agent_id: a3, user_id: u1, definition_version: 2, triggers: { cron: ['v3'] } },
      ]);
    });
  });
});
