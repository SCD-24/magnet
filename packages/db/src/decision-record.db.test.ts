import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_CHECK_VIOLATION,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';
import {
  WORKER,
  OWNER,
  CAP,
  USER_SQL,
  AGENT_SQL,
  INSERT_SQL,
  OWNER_INSERT_SQL,
  COUNT_SQL,
  DELETE_USER_SQL,
  agentA2,
  agentB,
  threadA,
  threadA2,
  threadB,
  recordId,
  asRole,
  seed,
  put,
  count,
  PRIVILEGE_SQL,
} from './__fixtures__/decision-record.js';

describe.skipIf(!dbUrl)('runtime.decision_record (0353, integration)', () => {
  it.each([WORKER, OWNER])('keeps each user to their own records as %s', async (role) => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA, agentA2, 'a');
      await put(c, B, threadB, agentB, 'b');
      await asRole(c, role, A);
      expect(await count(c, A, [threadA])).toBe(1);
      await asRole(c, role, A);
      const other = await c.query(COUNT_SQL, [[threadB]]);
      expect(other.rows[0]?.n).toBe(0);
      const peek = await c.query('SELECT 1 FROM runtime.decision_record WHERE user_id = $1', [B]);
      expect(peek.rowCount).toBe(0);
      await asRole(c, role, B);
      const mine = await c.query(COUNT_SQL, [[threadA]]);
      expect(mine.rows[0]?.n).toBe(0);
    });
  });

  it('shows nothing without a tenant, and updates or deletes nothing of another tenant', async () => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA, agentA2);
      await c.query('RESET ROLE');
      await asTenant(c, '');
      const bare = await c.query(COUNT_SQL, [[threadA]]);
      expect(bare.rows[0]?.n).toBe(0);
      await asRole(c, OWNER, B);
      const upd = await c.query(
        "UPDATE runtime.decision_record SET text = 'x' WHERE user_id = $1",
        [A],
      );
      const del = await c.query('DELETE FROM runtime.decision_record WHERE user_id = $1', [A]);
      expect([upd.rowCount, del.rowCount]).toEqual([0, 0]);
      expect(await count(c, A, [threadA])).toBe(1);
    });
  });

  it("refuses a row for another user, or naming another user's agent", async () => {
    await inTx(async (c) => {
      await seed(c);
      await asRole(c, WORKER, A);
      const foreignUser = [recordId(), B, threadB, agentB, 'x', []];
      await expectDenied(c, INSERT_SQL, foreignUser, PG_INSUFFICIENT_PRIVILEGE);
      const foreignAgent = [recordId(), A, threadA, agentB, 'x', []];
      await expectDenied(c, INSERT_SQL, foreignAgent, PG_INSUFFICIENT_PRIVILEGE);
      const noAgent = [recordId(), A, threadA, null, 'x', []];
      await expectDenied(c, INSERT_SQL, noAgent, PG_INSUFFICIENT_PRIVILEGE);
      await c.query(INSERT_SQL, [recordId(), A, threadA, agentA2, 'ok', []]);
      expect(await count(c, A, [threadA])).toBe(1);
    });
  });

  it('lets the worker insert and read only, and never set source or created_at', async () => {
    await inTx(async (c) => {
      await seed(c);
      const held = await c.query<{ col: string }>(PRIVILEGE_SQL, [WORKER]);
      const cols = ['agent_id', 'id', 'taint', 'text', 'thread_id', 'user_id'];
      expect(held.rows.map((r) => r.col).filter((x) => x.endsWith(':INSERT'))).toEqual(
        cols.map((name) => `${name}:INSERT`),
      );
      expect(held.rows.filter((r) => r.col.endsWith(':UPDATE'))).toEqual([]);
      await asRole(c, WORKER, A);
      const withSource = `INSERT INTO runtime.decision_record
        (id, user_id, thread_id, agent_id, text, taint, source)
        VALUES ($1, $2, $3, $4, 'x', '{}', 'user')`;
      await expectDenied(
        c,
        withSource,
        [recordId(), A, threadA, agentA2],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      const withClock = `INSERT INTO runtime.decision_record
        (id, user_id, thread_id, agent_id, text, taint, created_at)
        VALUES ($1, $2, $3, $4, 'x', '{}', now() - interval '1 year')`;
      await expectDenied(
        c,
        withClock,
        [recordId(), A, threadA, agentA2],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query(INSERT_SQL, [recordId(), A, threadA, agentA2, 'ok', ['web']]);
      const stored = await c.query<{ source: string; taint: string[] }>(
        'SELECT source, taint FROM runtime.decision_record WHERE thread_id = $1',
        [threadA],
      );
      expect(stored.rows).toEqual([{ source: 'agent', taint: ['web'] }]);
      await expectDenied(
        c,
        "UPDATE runtime.decision_record SET text = 'y'",
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'UPDATE runtime.decision_record SET taint = $1',
        [[]],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(c, 'DELETE FROM runtime.decision_record', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('refuses a record outside its limits', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asRole(c, WORKER, A);
      const bad = (text: string, taint: string[] | null): unknown[] => [
        recordId(),
        A,
        threadA,
        agentA2,
        text,
        taint,
      ];
      const refuse = async (params: unknown[], constraint: string): Promise<void> => {
        await c.query('SAVEPOINT bound');
        await expect(c.query(INSERT_SQL, params)).rejects.toMatchObject({
          code: PG_CHECK_VIOLATION,
          constraint,
        });
        await c.query('ROLLBACK TO bound');
      };
      await refuse(bad('x'.repeat(1001), []), 'decision_record_text_ck');
      await refuse(bad('', []), 'decision_record_text_ck');
      await refuse(
        bad(
          'x',
          Array.from({ length: 9 }, (_, i) => `l${String(i)}`),
        ),
        'decision_record_taint_ck',
      );
      await refuse(bad('x', ['']), 'decision_record_taint_ck');
      await refuse(bad('x', ['y'.repeat(33)]), 'decision_record_taint_ck');
      await refuse(bad('x', [null as unknown as string]), 'decision_record_taint_ck');
      await c.query('SAVEPOINT nulls');
      await expect(c.query(INSERT_SQL, bad('x', null))).rejects.toMatchObject({ code: '23502' });
      await c.query('ROLLBACK TO nulls');
      await c.query(INSERT_SQL, bad('x'.repeat(1000), ['web']));
      expect(await count(c, A, [threadA])).toBe(1);
    });
  });

  it('keeps a user record clean and an agent record tied to its agent', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asRole(c, OWNER, A);
      await c.query('SAVEPOINT user_taint');
      await expect(
        c.query(OWNER_INSERT_SQL, [recordId(), A, threadA, null, 'x', ['web'], 'user']),
      ).rejects.toMatchObject({ constraint: 'decision_record_user_clean_ck' });
      await c.query('ROLLBACK TO user_taint');
      await c.query('SAVEPOINT agent_less');
      await expect(
        c.query(OWNER_INSERT_SQL, [recordId(), A, threadA, null, 'x', [], 'agent']),
      ).rejects.toMatchObject({ constraint: 'decision_record_agent_ck' });
      await c.query('ROLLBACK TO agent_less');
      await c.query('SAVEPOINT source');
      await expect(
        c.query(OWNER_INSERT_SQL, [recordId(), A, threadA, null, 'x', [], 'system']),
      ).rejects.toMatchObject({ constraint: 'decision_record_source_ck' });
      await c.query('ROLLBACK TO source');
      await c.query(OWNER_INSERT_SQL, [recordId(), A, threadA, null, 'ok', [], 'user']);
    });
  });

  it('holds at most 50 records per thread and counts per user and thread', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asRole(c, WORKER, A);
      const fill = `INSERT INTO runtime.decision_record (id, user_id, thread_id, agent_id, text, taint)
        SELECT '2' || lpad(i::text, 25, '0'), $1, $2, $3, 'r' || i, '{}'
        FROM generate_series(1, $4::int) AS i`;
      await c.query(fill, [A, threadA, agentA2, CAP - 1]);
      await c.query(INSERT_SQL, [recordId(), A, threadA, agentA2, 'the 50th', []]);
      expect(await count(c, A, [threadA])).toBe(CAP);
      await asRole(c, WORKER, A);
      await c.query('SAVEPOINT cap');
      await expect(
        c.query(INSERT_SQL, [recordId(), A, threadA, agentA2, 'the 51st', []]),
      ).rejects.toMatchObject({
        code: PG_CHECK_VIOLATION,
        constraint: 'decision_record_thread_cap',
      });
      await c.query('ROLLBACK TO cap');
      await c.query(INSERT_SQL, [recordId(), A, threadA2, agentA2, 'another thread', []]);
      await asRole(c, WORKER, B);
      await c.query(INSERT_SQL, [recordId(), B, threadA, agentB, 'same id, other user', []]);
      expect(await count(c, A, [threadA])).toBe(CAP);
      expect(await count(c, B, [threadA])).toBe(1);
    });
  });

  it('holds the cap when two transactions write the same thread at once', async () => {
    const user = fixture('DX');
    const agent = fixture('DY');
    const thread = fixture('DZ');
    const open = async (): Promise<pg.Client> => {
      const c = new pg.Client({ connectionString: dbUrl });
      await c.connect();
      return c;
    };
    const batch = async (c: pg.Client, from: number): Promise<void> => {
      await c.query('BEGIN');
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE ' + WORKER);
      for (let i = from; i < from + 30; i += 1) {
        await c.query('SAVEPOINT one');
        try {
          await c.query(INSERT_SQL, [
            '3' + String(i).padStart(25, '0'),
            user,
            thread,
            agent,
            'r' + String(i),
            [],
          ]);
        } catch (error) {
          if ((error as { constraint?: string }).constraint !== 'decision_record_thread_cap')
            throw error;
          await c.query('ROLLBACK TO one');
        }
      }
      await c.query('COMMIT');
    };
    const [one, two] = [await open(), await open()];
    try {
      await one.query('BEGIN');
      await asTenant(one, user);
      await one.query(USER_SQL, [user, 'dr-' + user]);
      await one.query(AGENT_SQL, [agent, user, 'active']);
      await one.query('COMMIT');
      await Promise.all([batch(one, 0), batch(two, 100)]);
      await one.query('BEGIN');
      await asTenant(one, user);
      const total = await one.query<{ n: number }>(COUNT_SQL, [[thread]]);
      expect(total.rows[0]?.n).toBe(CAP);
      await one.query('COMMIT');
    } finally {
      await one.query('ROLLBACK').catch(() => undefined);
      await one.query('BEGIN');
      await asTenant(one, user);
      await one.query('DELETE FROM runtime.decision_record WHERE user_id = $1', [user]);
      await one.query('SET LOCAL ROLE registry_owner');
      await one.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
      await one.query('RESET ROLE');
      await one.query(DELETE_USER_SQL, [user]);
      await one.query('COMMIT');
      await one.end();
      await two.end();
    }
  });
});
