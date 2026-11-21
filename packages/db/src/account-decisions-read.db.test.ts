import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

/** Largest fixture id of this file: above all its events, below any real ULID. */
const TOP = fixture('Z');
const LIST = 'SELECT * FROM registry.list_account_decisions($1, $2)';
const ensure = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8)';
const COLUMNS = [
  'event_id',
  'decided_at',
  'decision',
  'actor_user_id',
  'actor_username',
  'target_user_id',
  'target_username',
];

/** Appends a decision event as registry_owner (the only role the policy lets write them). */
async function decision(
  c: pg.Client,
  id: string,
  type: string,
  actor: string,
  target: string,
  at: string,
): Promise<void> {
  await c.query('SET LOCAL ROLE registry_owner');
  await c.query(
    `INSERT INTO event_log.event (id, user_id, type, payload, occurred_at, source, trust)
     VALUES ($1, $2, $3, jsonb_build_object('actor', $4::text, 'target', $5::text), $6, 'agent-registry', 'system')`,
    [id, target, type, actor, target, at],
  );
  await c.query('RESET ROLE');
}

async function users(c: pg.Client): Promise<void> {
  await c.query('SET LOCAL ROLE registry_service');
  await c.query(ensure, [fixture('1'), 'iss', 'ad-1', 'alex', null, false, null, false]);
  await c.query(ensure, [fixture('2'), 'iss', 'ad-2', 'sam', null, false, null, false]);
  await c.query('RESET ROLE');
}

async function list(c: pg.Client, limit: number, before: string | null) {
  await c.query('SET LOCAL ROLE registry_service');
  try {
    return (await c.query<Record<string, string | null>>(LIST, [limit, before])).rows;
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)('account decisions read (0220) (integration)', () => {
  it('lists newest first with names, mapping the event type to a decision', async () => {
    await inTx(async (c) => {
      await users(c);
      await decision(
        c,
        fixture('A'),
        'account.rejected',
        fixture('1'),
        fixture('2'),
        '2025-05-14T10:00:00Z',
      );
      await decision(
        c,
        fixture('C'),
        'account.approved',
        fixture('1'),
        fixture('2'),
        '2025-05-14T12:00:00Z',
      );
      await decision(
        c,
        fixture('B'),
        'account.rejected',
        fixture('1'),
        fixture('2'),
        '2025-05-14T11:00:00Z',
      );
      const rows = await list(c, 50, TOP);
      expect(rows.map((r) => r['event_id'])).toEqual([fixture('C'), fixture('B'), fixture('A')]);
      expect(rows.map((r) => r['decision'])).toEqual(['approved', 'rejected', 'rejected']);
      expect(rows[0]).toMatchObject({
        actor_user_id: fixture('1'),
        actor_username: 'alex',
        target_user_id: fixture('2'),
        target_username: 'sam',
      });
    });
  });

  it('pages by the last event id of the previous page, without gaps or repeats', async () => {
    await inTx(async (c) => {
      await users(c);
      for (const [i, s] of ['1', '2', '3', '4', '5'].entries()) {
        await decision(
          c,
          fixture(s),
          'account.approved',
          fixture('1'),
          fixture('2'),
          `2025-05-14T1${i}:00:00Z`,
        );
      }
      const first = await list(c, 2, TOP);
      const second = await list(c, 2, first[1]?.['event_id'] ?? null);
      const third = await list(c, 2, second[1]?.['event_id'] ?? null);
      const ids = [...first, ...second, ...third].map((r) => r['event_id']);
      expect(ids).toEqual(['5', '4', '3', '2', '1'].map((s) => fixture(s)));
      expect(third).toHaveLength(1);
      expect(await list(c, 2, fixture('1'))).toEqual([]);
    });
  });

  it('shows a deleted user with a NULL username and keeps the id', async () => {
    await inTx(async (c) => {
      await users(c);
      await decision(
        c,
        fixture('A'),
        'account.approved',
        fixture('1'),
        fixture('2'),
        '2025-05-14T10:00:00Z',
      );
      for (const id of [fixture('1'), fixture('2')]) {
        await asTenant(c, id);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [id]);
      }
      const rows = await list(c, 50, TOP);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_user_id: fixture('1'),
        actor_username: null,
        target_user_id: fixture('2'),
        target_username: null,
      });
    });
  });

  it('returns only the documented columns, no email or payload', async () => {
    await inTx(async (c) => {
      await users(c);
      await decision(
        c,
        fixture('A'),
        'account.approved',
        fixture('1'),
        fixture('2'),
        '2025-05-14T10:00:00Z',
      );
      const rows = await list(c, 50, TOP);
      expect(rows.map((r) => r['event_id'])).toEqual([fixture('A')]);
      expect(Object.keys(rows[0] ?? {})).toEqual(COLUMNS);
    });
  });

  it('is fed by decide_account (approve after reject gives two rows)', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(ensure, [fixture('1'), 'iss', 'ad-1', 'alex', null, false, null, false]);
      await c.query(ensure, [fixture('2'), 'iss', 'ad-2', 'sam', 'sam@x.io', true, null, false]);
      const decide = 'SELECT registry.decide_account($1, $2, $3)';
      await c.query(decide, [fixture('1'), fixture('2'), 'rejected']);
      await c.query(decide, [fixture('1'), fixture('2'), 'approved']);
      const res = await c.query<Record<string, string>>(LIST, [50, null]);
      const mine = res.rows.filter((r) => r['target_user_id'] === fixture('2'));
      expect(mine.map((r) => r['decision']).sort()).toEqual(['approved', 'rejected']);
      expect(
        mine.every((r) => r['actor_username'] === 'alex' && r['target_username'] === 'sam'),
      ).toBe(true);
      expect(JSON.stringify(res.rows)).not.toContain('sam@x.io');
    });
  });

  it('rejects a limit outside 1 to 200', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      for (const bad of [0, 201, null]) {
        await c.query('SAVEPOINT lim');
        await expect(c.query(LIST, [bad, null])).rejects.toThrow(/limit must be 1 to 200/);
        await c.query('ROLLBACK TO lim');
      }
      await expect(c.query(LIST, [200, null])).resolves.toBeDefined();
    });
  });

  it('is refused to tenant roles', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(c, LIST, [50, null], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
