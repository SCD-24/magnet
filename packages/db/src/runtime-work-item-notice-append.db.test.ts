import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const NOTICE_FILE = '0265_work_item_budget_notice.sql';

const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, $6::jsonb)`;

const VIA = 'work_item_notice';

function args(
  user: string,
  over: { type?: string; source?: string; trust?: string; via?: string | null } = {},
): unknown[] {
  const via = over.via === undefined ? VIA : over.via;
  const payload = {
    threadId: randomUlid(),
    agentId: randomUlid(),
    text: 'x',
    ...(via ? { via } : {}),
  };
  return [
    randomUlid(),
    user,
    over.type ?? 'agent.reply',
    over.source ?? 'agent-runtime',
    over.trust ?? 'system',
    JSON.stringify(payload),
  ];
}

describe.skipIf(!dbUrl)('runtime_service work-item notice append (0265, integration)', () => {
  const user = fixture('WN1');
  const other = fixture('WN2');

  it('lets runtime_service append the budget notice for its tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const res = await c.query(INSERT_SQL, args(user));
      expect(res.rowCount).toBe(1);
    });
  });

  it('refuses an agent.reply that is anything else', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const denied = [
        args(user, { via: null }),
        args(user, { via: 'routine_delivery' }),
        args(user, { via: 'room_post' }),
        args(user, { trust: 'untrusted' }),
        args(user, { trust: 'user' }),
        args(user, { source: 'agent-worker' }),
        args(user, { source: 'agent:' + randomUlid() }),
        args(other),
      ];
      for (const row of denied) {
        await expectDenied(c, INSERT_SQL, row, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('keeps every earlier branch of the policy', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const allowed = [
        { type: 'question.expired' },
        { type: 'agent.message.dropped' },
        { type: 'room.wake_capped' },
        { type: 'agent_wake.event_abandoned' },
        { type: 'task.created' },
        { type: 'agent.message', source: 'agent:' + randomUlid(), trust: 'untrusted' },
        { type: 'step.model_call', trust: 'untrusted' },
      ];
      for (const over of allowed) {
        const row = args(user, { ...over, via: null });
        expect((await c.query(INSERT_SQL, row)).rowCount).toBe(1);
      }
      for (const type of [
        'question.asked',
        'question.answered',
        'task.feedback',
        'policy.decision',
      ]) {
        await expectDenied(
          c,
          INSERT_SQL,
          args(user, { type, via: null }),
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('creates the two partial indexes', async () => {
    await inTx(async (c) => {
      const res = await c.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE indexname IN ('task_work_item_owner_idx', 'work_item_notice_key_idx')
          ORDER BY indexname`,
      );
      expect(res.rows.map((r) => r.indexname)).toEqual([
        'task_work_item_owner_idx',
        'work_item_notice_key_idx',
      ]);
      expect(res.rows[0]?.indexdef).toMatch(
        /\(owner_agent_id, id\) WHERE \(work_item_id IS NOT NULL\)/,
      );
      expect(res.rows[1]?.indexdef).toMatch(/noticeKey/);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, NOTICE_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
